// Exact world checkpoints: the bridge's view of box3d_snapshot.c. See that file.
#ifndef B3W_BOX3D_SNAPSHOT_H
#define B3W_BOX3D_SNAPSHOT_H

#include <box3d/box3d.h>
#include <stdint.h>

/** A malloc'ed image of the world's complete simulation state and the geometry it names, or NULL. *outSize gets its length. */
uint8_t* b3w_snapshot_capture(b3WorldId world, int* outSize);
/** 1 when [data, size) is a well-formed image of this build's format. Touches nothing. */
int b3w_snapshot_check(const uint8_t* data, int size);
/** Overwrite the world with the image. Returns the holder of the geometry the restored shapes borrow (release it with
 * b3w_snapshot_release after the world is destroyed or restored again), or NULL when the image was refused. After a
 * refusal that got past the header the world is unusable and must be destroyed. */
void* b3w_snapshot_restore(b3WorldId world, const uint8_t* data, int size);
void b3w_snapshot_release(void* holder);
/** The world settings Box3D has no getter for. out4: contact hertz, contact damping ratio, contact push-out speed, speculative margin on (0/1). */
void b3w_snapshot_tuning(b3WorldId world, float* out4);

// The force (N) and torque (N m) a joint carried in the last sub-step, on body B, in world axes. As
// b3Joint_GetConstraintForce and b3Joint_GetConstraintTorque, with two readings of Box3D v0.1.0 put right: a hinge's
// torque about its axis (v0.1.0 adds it twice) and a slider's force (v0.1.0 puts the force along the slide on frame A's
// z axis and the side forces on x and y, and adds the upper stop with the sign of the lower one). Both are fixed in
// Box3D's main branch; when the pinned release moves past v0.1.0 this can go back to the two calls above.
void b3w_joint_reaction(b3JointId id, b3Vec3* force, b3Vec3* torque);

#endif
