// Exact checkpoints of a Box3D world, for the browser bridge (box3d_web.c).
//
// Box3D v0.1.0 already carries a complete world snapshot: the image its recording player restores
// in place when it seeks backwards (src/world_snapshot.c). The player checks the StateHash of every
// frame after such a seek, so the image holds everything the next step reads: the solver sets and
// their body sims and states, the contact array with every manifold and its warm-start impulses,
// the constraint graph colouring, islands and sleep timers, joints with their accumulated impulses,
// sensors, the broad-phase trees, move buffer and pair set, and the id pools with their free lists.
//
// This file is the only one that reaches into Box3D's internal headers. It wraps the two internal
// calls in a self-contained image: [magic, version, snapshot bytes, the geometry registry that the
// snapshot names hulls, meshes, height fields and compounds by]. The bridge stores that image
// inside its own checkpoint (with its body table) and hands it back to b3w_snapshot_restore.
//
// Restoring overwrites a live world in place, as the player does; the world must have been created
// with the same definition (the bridge creates every world the same way). Meshes and height fields
// are used by reference, so the restored shapes borrow geometry blobs that the returned holder owns;
// release the holder after the world is destroyed or restored again.
#include "box3d_snapshot.h"

#include "body.h"
#include "container.h"
#include "id_pool.h"
#include "island.h"
#include "joint.h"
#include "shape.h"
#include "solver_set.h"
#include "core.h"
#include "physics_world.h"
#include "recording.h"
#include "recording_replay.h"
#include "world_snapshot.h"

#include <stddef.h>
#include <stdlib.h>
#include <string.h>

#define B3W_SNAP_MAGIC 0x53573342u // 'B3WS'
#define B3W_SNAP_VERSION 1u

typedef struct B3WSnapshotHolder
{
	b3RegistrySlot* slots;
	int count;
} B3WSnapshotHolder;

static void b3w_put_u32(uint8_t* out, uint32_t value) { memcpy(out, &value, 4); }
static uint32_t b3w_get_u32(const uint8_t* in) { uint32_t value; memcpy(&value, in, 4); return value; }

// The snapshot writes each live shape as its raw struct before its geometry record, so the struct still holds the
// address of its hull, mesh, height field or compound. The restore ignores that address (it resolves the geometry
// through the registry), but it differs between worlds. Zero it, so that equal states give equal bytes. Walks the
// image in the order b3SerializeWorld writes it; returns false if the image is not laid out as expected.
typedef struct B3WImageCursor { uint8_t* p; uint8_t* end; bool ok; } B3WImageCursor;
static int32_t b3w_take_i32(B3WImageCursor* c)
{
	int32_t v = 0;
	if (c->ok == false || c->end - c->p < 4) { c->ok = false; return 0; }
	memcpy(&v, c->p, 4); c->p += 4;
	return v;
}
static void b3w_skip(B3WImageCursor* c, int64_t bytes)
{
	if (c->ok == false || bytes < 0 || (int64_t)(c->end - c->p) < bytes) { c->ok = false; return; }
	c->p += bytes;
}
static void b3w_skip_array(B3WImageCursor* c, int element)
{
	const int32_t count = b3w_take_i32(c);
	if (count < 0) { c->ok = false; return; }
	b3w_skip(c, (int64_t)count * element);
}
// The geometry union of a live shape holds what its kind uses (a sphere, a capsule, or a pointer and for a mesh its
// scale). A shape slot that is reused keeps the previous shape's bytes past that: a box (a hull) made in the slot of a
// destroyed sphere still carries the sphere's radius after its hull pointer. The restore clears the union and takes the
// geometry from its own record, so a restored world writes zeros there, and the first checkpoint after a restore
// differed from the one restored by those 4 bytes (ND-6, docs/ROBUSTNESS.md). Zero what the kind does not use.
#define B3W_GEOMETRY_UNION_BYTES (sizeof(b3Capsule) > sizeof(b3Mesh) ? sizeof(b3Capsule) : sizeof(b3Mesh))
static void b3w_clear_geometry_tail(uint8_t* raw, size_t used)
{
	if (used < B3W_GEOMETRY_UNION_BYTES) memset(raw + offsetof(b3Shape, capsule) + used, 0, B3W_GEOMETRY_UNION_BYTES - used);
}
#define B3W_ELEMENT(type, member) ((int)sizeof(*((type*)0)->member.data))

static bool b3w_canonicalize(uint8_t* image, int size)
{
	B3WImageCursor c = { image, image + size, true };
	b3w_skip(&c, 16); // header
	b3w_skip(&c, (int64_t)sizeof(b3Vec3) + 7 * 4 + 8 + 4 + 4 + 4 + 4 + (int64_t)sizeof(b3Capacity) + 1); // world scalars
	for (int pool = 0; pool < 6; ++pool) { b3w_take_i32(&c); b3w_skip_array(&c, B3W_ELEMENT(b3IdPool, freeArray)); }
	const int32_t sets = b3w_take_i32(&c);
	for (int32_t i = 0; i < sets && c.ok; ++i)
	{
		b3w_take_i32(&c);
		b3w_skip_array(&c, B3W_ELEMENT(b3SolverSet, bodySims));
		b3w_skip_array(&c, B3W_ELEMENT(b3SolverSet, bodyStates));
		b3w_skip_array(&c, B3W_ELEMENT(b3SolverSet, jointSims));
		b3w_skip_array(&c, B3W_ELEMENT(b3SolverSet, contactIndices));
		b3w_skip_array(&c, B3W_ELEMENT(b3SolverSet, islandSims));
	}
	b3w_skip_array(&c, (int)sizeof(b3Body));
	const int32_t shapes = b3w_take_i32(&c);
	for (int32_t i = 0; i < shapes && c.ok; ++i)
	{
		uint8_t* raw = c.p;
		b3w_skip(&c, (int64_t)sizeof(b3Shape));
		b3w_skip_array(&c, (int)sizeof(b3SurfaceMaterial));
		const int32_t kind = b3w_take_i32(&c);
		if (c.ok == false) break;
		if (kind == (int32_t)b3_sphereShape)
		{
			b3w_skip(&c, (int64_t)sizeof(b3Sphere));
			if (c.ok) b3w_clear_geometry_tail(raw, sizeof(b3Sphere));
		}
		else if (kind == (int32_t)b3_capsuleShape) b3w_skip(&c, (int64_t)sizeof(b3Capsule));
		else if (kind == (int32_t)b3_hullShape || kind == (int32_t)b3_heightShape || kind == (int32_t)b3_compoundShape || kind == (int32_t)b3_meshShape)
		{
			b3w_skip(&c, kind == (int32_t)b3_meshShape ? 4 + (int64_t)sizeof(b3Vec3) : 4);
			if (c.ok)
			{
				memset(raw + offsetof(b3Shape, hull), 0, sizeof(void*));
				b3w_clear_geometry_tail(raw, kind == (int32_t)b3_meshShape ? sizeof(b3Mesh) : sizeof(void*));
			}
		}
		else if (kind != -1) c.ok = false;
	}
	return c.ok;
}

uint8_t* b3w_snapshot_capture(b3WorldId worldId, int* outSize)
{
	*outSize = 0;
	b3World* world = b3GetWorldFromId(worldId);
	if (world == NULL || world->locked) return NULL;
	b3Recording* rec = b3CreateRecording(0);
	if (rec == NULL) return NULL;
	b3RecBuffer image = { 0 };
	const int imageSize = b3SerializeWorld(world, &image, rec);
	if (b3w_canonicalize(image.data, imageSize) == false)
	{
		b3RecBufFree(&image);
		b3DestroyRecording(rec);
		return NULL;
	}
	const b3GeometryRegistry* registry = &rec->registry;
	size_t total = 16u + (size_t)imageSize;
	for (int i = 0; i < registry->count; ++i) total += 8u + (size_t)registry->entries[i].byteCount;
	uint8_t* out = (uint8_t*)malloc(total);
	if (out != NULL && total <= 0x7FFFFFFFu)
	{
		uint8_t* p = out;
		b3w_put_u32(p, B3W_SNAP_MAGIC); b3w_put_u32(p + 4, B3W_SNAP_VERSION);
		b3w_put_u32(p + 8, (uint32_t)imageSize); p += 12;
		memcpy(p, image.data, (size_t)imageSize); p += imageSize;
		b3w_put_u32(p, (uint32_t)registry->count); p += 4;
		for (int i = 0; i < registry->count; ++i)
		{
			const b3GeometryEntry* entry = registry->entries + i;
			b3w_put_u32(p, (uint32_t)entry->kind); b3w_put_u32(p + 4, (uint32_t)entry->byteCount); p += 8;
			if (entry->byteCount > 0) memcpy(p, entry->bytes, (size_t)entry->byteCount);
			p += entry->byteCount;
		}
		*outSize = (int)total;
	}
	else if (out != NULL)
	{
		free(out);
		out = NULL;
	}
	b3RecBufFree(&image);
	b3DestroyRecording(rec);
	return out;
}

void b3w_snapshot_tuning(b3WorldId worldId, float* out4)
{
	const b3World* world = b3GetWorldFromId(worldId);
	if (world == NULL) return;
	out4[0] = world->contactHertz;
	out4[1] = world->contactDampingRatio;
	out4[2] = world->contactSpeed;
	out4[3] = world->enableSpeculative ? 1.0f : 0.0f;
}

void b3w_snapshot_release(void* holderPointer)
{
	B3WSnapshotHolder* holder = (B3WSnapshotHolder*)holderPointer;
	if (holder == NULL) return;
	for (int i = 0; i < holder->count; ++i)
	{
		b3RegistrySlot* slot = holder->slots + i;
		if (slot->live != NULL && slot->kind == b3_geometryCompound) b3Free(slot->live, (size_t)slot->byteCount);
		if (slot->bytes != NULL) b3Free(slot->bytes, slot->byteCount > 0 ? (size_t)slot->byteCount : 1u);
	}
	if (holder->slots != NULL) b3Free(holder->slots, (size_t)holder->count * sizeof(b3RegistrySlot));
	free(holder);
}

// Events are outputs of the step that made them. Those of the world that is overwritten must not be
// reported after the restore; the next step fills the buffers afresh.
static void b3w_clear_events(b3World* world)
{
	b3Array_Clear(world->bodyMoveEvents);
	b3Array_Clear(world->sensorBeginEvents);
	b3Array_Clear(world->contactBeginEvents);
	b3Array_Clear(world->sensorEndEvents[0]);
	b3Array_Clear(world->sensorEndEvents[1]);
	b3Array_Clear(world->contactEndEvents[0]);
	b3Array_Clear(world->contactEndEvents[1]);
	b3Array_Clear(world->contactHitEvents);
	b3Array_Clear(world->jointEvents);
}

int b3w_snapshot_check(const uint8_t* data, int size)
{
	if (data == NULL || size < 16) return 0;
	if (b3w_get_u32(data) != B3W_SNAP_MAGIC || b3w_get_u32(data + 4) != B3W_SNAP_VERSION) return 0;
	const uint32_t imageSize = b3w_get_u32(data + 8);
	if ((uint64_t)imageSize + 16u > (uint64_t)size) return 0;
	const uint8_t* p = data + 12 + imageSize;
	const uint8_t* end = data + size;
	const uint32_t count = b3w_get_u32(p); p += 4;
	if (count > 1000000u) return 0;
	for (uint32_t i = 0; i < count; ++i)
	{
		if (end - p < 8) return 0;
		const uint32_t kind = b3w_get_u32(p), bytes = b3w_get_u32(p + 4);
		p += 8;
		if (kind > (uint32_t)b3_geometryCompound || (uint64_t)bytes > (uint64_t)(end - p)) return 0;
		p += bytes;
	}
	return p == end;
}

void* b3w_snapshot_restore(b3WorldId worldId, const uint8_t* data, int size)
{
	if (b3w_snapshot_check(data, size) == 0) return NULL;
	b3World* world = b3GetWorldFromId(worldId);
	if (world == NULL || world->locked) return NULL;
	const uint32_t imageSize = b3w_get_u32(data + 8);
	const uint8_t* image = data + 12;
	const uint8_t* p = image + imageSize;
	const int count = (int)b3w_get_u32(p); p += 4;

	B3WSnapshotHolder* holder = (B3WSnapshotHolder*)calloc(1u, sizeof(B3WSnapshotHolder));
	if (holder == NULL) return NULL;
	holder->count = count;
	if (count > 0)
	{
		holder->slots = (b3RegistrySlot*)b3Alloc((size_t)count * sizeof(b3RegistrySlot));
		memset(holder->slots, 0, (size_t)count * sizeof(b3RegistrySlot));
	}
	for (int i = 0; i < count; ++i)
	{
		b3RegistrySlot* slot = holder->slots + i;
		const uint32_t kind = b3w_get_u32(p), bytes = b3w_get_u32(p + 4);
		p += 8;
		slot->kind = (b3GeometryKind)kind;
		slot->byteCount = (int)bytes;
		// b3Alloc aligns to 64 bytes, as the geometry blobs expect.
		slot->bytes = (uint8_t*)b3Alloc(bytes > 0 ? (size_t)bytes : 1u);
		if (bytes > 0) memcpy(slot->bytes, p, bytes);
		p += bytes;
	}

	b3RecReader reader;
	memset(&reader, 0, sizeof(reader));
	reader.replayWorldId = worldId;
	reader.ok = true;
	reader.slots = holder->slots;
	reader.slotCount = count;
	if (b3DeserializeIntoShell(image, (int)imageSize, world, &reader) == false)
	{
		// A failed restore leaves the world half overwritten; the caller resets it.
		b3w_snapshot_release(holder);
		return NULL;
	}
	b3w_clear_events(world);
	return holder;
}

// Two axes across a hinge's or an unsteered wheel's own axis, along which the solver keeps its sideways torque.
static b3Vec3 b3w_perp_axis(b3Quat quatA, b3Quat relQ, b3Vec3 axis)
{
    return b3MulSV(0.5f, b3RotateVector(quatA, b3Add(b3MulSV(relQ.s, axis), b3Cross(relQ.v, axis))));
}

// Angular impulses of a sub-step, each put back on the axis the solver applied it along (the b3WarmStart... functions).
static b3Vec3 b3w_hinge_torque(const b3RevoluteJoint* joint)
{
    const float axial = joint->springImpulse + joint->motorImpulse + joint->lowerImpulse - joint->upperImpulse;
    return b3Blend3(joint->perpImpulse.x, joint->perpAxisX, joint->perpImpulse.y, joint->perpAxisY, axial, joint->rotationAxisZ);
}

static b3Vec3 b3w_ball_torque(const b3SphericalJoint* joint)
{
    return b3Add(b3Add(joint->springImpulse, joint->motorImpulse),
        b3Blend2(-joint->swingImpulse, joint->swingAxis, joint->lowerTwistImpulse - joint->upperTwistImpulse, joint->twistJacobian));
}

static b3Vec3 b3w_wheel_torque(const b3WheelJoint* joint, b3Quat quatA, b3Quat quatB)
{
    if (b3DotQuat(quatA, quatB) < 0.0f) quatB = b3NegateQuat(quatB);
    const b3Matrix3 matrixA = b3MakeMatrixFromQuat(quatA);
    const b3Vec3 spinAxis = b3RotateVector(quatB, b3Vec3_axisZ);
    if (!joint->enableSteering)
    {
        const b3Quat relQ = b3InvMulQuat(quatA, quatB);
        return b3Blend3(joint->angularImpulse.x, b3w_perp_axis(quatA, relQ, b3Vec3_axisX), joint->angularImpulse.y,
            b3w_perp_axis(quatA, relQ, b3Vec3_axisY), joint->spinImpulse, spinAxis);
    }
    const float cs = b3Dot(spinAxis, matrixA.cz), ss = -b3Dot(spinAxis, matrixA.cy), square = cs * cs + ss * ss;
    const b3Vec3 steeringAxis = b3MulSV(square > 0.0f ? 1.0f / square : 0.0f,
        b3Cross(spinAxis, b3Sub(b3MulSV(-cs, matrixA.cy), b3MulSV(ss, matrixA.cz))));
    const float steering = joint->steeringSpringImpulse + joint->lowerSteeringImpulse - joint->upperSteeringImpulse;
    return b3Blend3(joint->angularImpulse.x, b3Cross(spinAxis, matrixA.cx), joint->spinImpulse, spinAxis, steering, steeringAxis);
}

void b3w_joint_reaction(b3JointId id, b3Vec3* force, b3Vec3* torque)
{
    *force = b3Joint_GetConstraintForce(id);
    *torque = b3Joint_GetConstraintTorque(id);
    b3World* world = b3GetWorld(id.world0);
    const b3JointSim* base = b3GetJointSim(world, b3GetJointFullId(world, id));
    const b3Quat quatA = b3MulQuat(b3GetBodyTransform(world, base->bodyIdA).q, base->localFrameA.q);
    switch (base->type)
    {
        case b3_revoluteJoint:
        {
            *torque = b3MulSV(world->inv_h, b3w_hinge_torque(&base->revoluteJoint));
            break;
        }
        case b3_prismaticJoint:
        {
            const b3PrismaticJoint* joint = &base->prismaticJoint;
            const b3Vec3 impulse = { joint->springImpulse + joint->motorImpulse + joint->lowerImpulse - joint->upperImpulse,
                joint->perpImpulse.x, joint->perpImpulse.y };
            *force = b3RotateVector(quatA, b3MulSV(world->inv_h, impulse));
            *torque = b3MulSV(world->inv_h, joint->angularImpulse);
            break;
        }
        case b3_sphericalJoint:
        {
            *torque = b3MulSV(world->inv_h, b3w_ball_torque(&base->sphericalJoint));
            break;
        }
        case b3_wheelJoint:
        {
            const b3WheelJoint* joint = &base->wheelJoint;
            const b3Vec3 impulse = { joint->suspensionSpringImpulse + joint->lowerSuspensionImpulse - joint->upperSuspensionImpulse,
                joint->linearImpulse.x, joint->linearImpulse.y };
            const b3Quat quatB = b3MulQuat(b3GetBodyTransform(world, base->bodyIdB).q, base->localFrameB.q);
            *force = b3RotateVector(quatA, b3MulSV(world->inv_h, impulse));
            *torque = b3MulSV(world->inv_h, b3w_wheel_torque(joint, quatA, quatB));
            break;
        }
        default: break;
    }
}

// Replaced functions. wasm/CMakeLists.txt renames v0.1.0's own versions to b3w_upstream_..., so Box3D calls these two.

void b3w_upstream_joint_reaction(b3World* world, b3JointSim* sim, float invTimeStep, float* force, float* torque);
void b3w_upstream_warm_start_wheel(b3JointSim* base, b3StepContext* context);

// The force and torque that the solver holds against a joint's thresholds. v0.1.0 adds up impulses along axes of length one
// half as if they were unit vectors (a bent hinge or parallel joint counts twice), leaves the torque across a wheel's axle
// and its steering out, and the springs of hinges and sliders, and turns a ball joint's cone torque round.
void b3GetJointReaction(b3World* world, b3JointSim* sim, float invTimeStep, float* force, float* torque)
{
    b3w_upstream_joint_reaction(world, sim, invTimeStep, force, torque);
    b3Vec3 impulse;
    switch (sim->type)
    {
        case b3_revoluteJoint: impulse = b3w_hinge_torque(&sim->revoluteJoint); break;
        case b3_sphericalJoint: impulse = b3w_ball_torque(&sim->sphericalJoint); break;
        case b3_wheelJoint: impulse = b3w_wheel_torque(&sim->wheelJoint, sim->wheelJoint.frameA.q, sim->wheelJoint.frameB.q); break;
        case b3_parallelJoint:
        {
            const b3ParallelJoint* joint = &sim->parallelJoint;
            impulse = b3Blend2(joint->perpImpulse.x, joint->perpAxisX, joint->perpImpulse.y, joint->perpAxisY);
            break;
        }
        case b3_prismaticJoint:
        {
            const b3PrismaticJoint* joint = &sim->prismaticJoint;
            const b3Vec3 linear = { joint->springImpulse + joint->motorImpulse + joint->lowerImpulse - joint->upperImpulse,
                joint->perpImpulse.x, joint->perpImpulse.y };
            *force = b3Length(linear) * invTimeStep;
            return;
        }
        default: return;
    }
    *torque = b3Length(impulse) * invTimeStep;
}

// v0.1.0 applies the motor impulse of a wheel without steering twice at the start of each sub-step, about each body's axle.
// The motor then delivers up to twice its limit, and one that holds a load swings between none of it and all of it.
void b3WarmStartWheelJoint(b3JointSim* base, b3StepContext* context)
{
    b3WheelJoint* joint = &base->wheelJoint;
    if (joint->enableSteering || joint->spinImpulse == 0.0f)
    {
        b3w_upstream_warm_start_wheel(base, context);
        return;
    }
    // Upstream's function without the motor, and the motor once, about the wheel's axle.
    const float spin = joint->spinImpulse;
    joint->spinImpulse = 0.0f;
    b3w_upstream_warm_start_wheel(base, context);
    joint->spinImpulse = spin;
    b3BodyState* stateA = joint->indexA == B3_NULL_INDEX ? NULL : context->states + joint->indexA;
    b3BodyState* stateB = joint->indexB == B3_NULL_INDEX ? NULL : context->states + joint->indexB;
    const b3Quat quatB = stateB == NULL ? joint->frameB.q : b3MulQuat(stateB->deltaRotation, joint->frameB.q);
    const b3Vec3 impulse = b3MulSV(spin, b3RotateVector(quatB, b3Vec3_axisZ));
    if (stateA != NULL && (stateA->flags & b3_dynamicFlag))
        stateA->angularVelocity = b3Sub(stateA->angularVelocity, b3MulMV(base->invIA, impulse));
    if (stateB != NULL && (stateB->flags & b3_dynamicFlag))
        stateB->angularVelocity = b3Add(stateB->angularVelocity, b3MulMV(base->invIB, impulse));
}
