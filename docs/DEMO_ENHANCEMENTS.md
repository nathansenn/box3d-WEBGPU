# 100 ways to enhance the Studio demos in the Apex AGI film

The film (68.8 s, December 2026 cut) shows six Studio scenes: the suspension footbridge, the canopy, the plate press,
the glass impact, the flume and the river, then two Apex flow studies. Each item below says what to change, why (what the
film or the model shows now), and where. "Physics" items change what the model computes; "Look" items change only the
picture; "Film" items change only the cut. Items are ordered within each section by how much they would improve the shot.

Evidence comes from the film's frames and telemetry, the three model reviews behind PR #20 and each model's document in
`docs/`. Nothing here has been built yet.

## Suspension footbridge (`src/engine/si-suspension-collapse.ts`, `src/studio/si-bridge-study.ts`, `src/studio/world.ts`)

1. **Physics: member-to-member contact.** The falling west tower passes through the approach deck (film, about 13.8 s). Add capsule contact between tower columns, portal, girders and the approach spans.
2. **Physics: draw the tower's bent shape.** Each column is drawn as a rigid lean about its base; the model has plastic hinges along it. Skin the column on its nodes so the hinge kinks are visible.
3. **Look: show the ruptured backstay recoiling.** It is hidden on rupture. Release its strand as a falling cable with the recoil of its stored strain energy.
4. **Look: utilisation colour on members.** Tint each strand and girder by force over capacity, so the load moving to the neighbours and the backstay reaching 100 % are visible before it snaps.
5. **Film: a close camera on the anchorage at the rupture.** The snap happens at a socket that is small in the wide shot; cut to it for half a second, then back to the wide fall.
6. **Film: slow motion around the rupture.** Run ×0.25 from 9.6 to 10.4 s of model time, then real time for the fall, as the canopy shot does.
7. **Look: splash and spray when the deck reaches the river.** `river-impacts.ts` already drives splashes for falling bodies; feed it the deck nodes that cross the water surface (`deckInWater`).
8. **Look: people on the deck.** The crowd is mass only. Draw instanced pedestrians at the modelled density (5 kN/m² is about 7 people/m²), moving with the deck and falling with it.
9. **Physics: pedestrians separate from the deck.** Today they fall with it as attached mass; let the crowd mass leave the deck as particles when the deck accelerates downward faster than g.
10. **Physics: hanger zipper case.** The reviewer measured that hangers with less than about 12 % of their area left zip under a full crowd; add that load case as a second failure mode (the Kutai Kartanegara type).
11. **Physics: main cable wire-by-wire failure (Morbi).** Model a cable as bundles that fail in sequence, so a corroded main cable can unravel rather than snap at once.
12. **Physics: dynamic amplification check.** The collapse model's hanger peaks after a cut are a few kN above the linear model's, because explicit steps do not damp fast strand vibration; add stiffness-proportional damping and compare with the 1.5–2.0 factor in the guidance documents (read them first; only secondary summaries were checked).
13. **Physics: away from the threshold.** The 22 % backstay sits just past rupture (22.3 % holds). Show a sweep (27 %, 22 %, 17 %) side by side so the film shows a margin, not a knife edge.
14. **Look: dust and debris at the bearings.** All four bearings tear from their piers with no visible damage; add concrete spall particles at the pier seats.
15. **Look: the deck timber breaking.** Planks stay whole as the deck folds; break the plank instances where the girder hinges.
16. **Film: an as-built split screen.** The same crowd on the as-built bridge (it stands) beside the corroded one (it falls) makes the cause visible.
17. **Look: water reflection of the collapse.** The river's planar reflection is drawn from the previous frame (the reason a cold-drawn frame differs); draw it from the current frame so fast motion reflects without lag.
18. **Look: cut hangers readable at distance.** In the old six-cut shot the cut hangers were thin red lines 11 m away; widen the highlight in screen space for failed members.

## Canopy (`src/engine/cloth.ts`, `src/studio/canopy-si.ts`)

19. **Physics: cable pockets that slide.** The fabric is bonded to the edge cables, so tears start one cell inside them; model the cable running through a pocket with friction.
20. **Physics: a realistic load case for the film.** 21 kPa is a test to failure (design snow is about 0.5–3 kPa). Use an aged, notched fabric under a real storm: snow plus wind gust on a pre-existing defect.
21. **Look: visible snow.** The snow is modelled as mass but not drawn. Draw a snow layer whose depth follows q/(ρg) on each triangle and slides off steep fabric with the model.
22. **Physics: tear speed limit.** A tear moves at most one edge per step (18 m/s); substep the tear front so it can run at the fabric's real tear speed.
23. **Physics: finer tear paths.** Tears follow the 0.3 m mesh, so a diagonal tear is a staircase; refine the mesh adaptively ahead of a crack tip.
24. **Physics: defect-driven initiation.** Where a tear starts depends on the mesh; seed a stated defect (a cut, a worn seam) and start the tear there.
25. **Physics: self-collision of flaps.** Torn flaps pass through each other when they fold; enable cloth self-collision on the torn pieces.
26. **Film: hold until the panel lands.** At 6.8 s the torn panel is still dropping; extend the shot by 1–2 s at real time.
27. **Look: weave texture at the tear.** Draw fraying yarn ends along cut edges (short line instances along `cutMask`).
28. **Look: yarn stress colour.** Tint the fabric by warp/weft stress over strength so the tear's path is visible before it opens.
29. **Physics: seams and clamping plates.** Not modelled; add seams as weaker lines so tears can run along a seam, as real membranes often fail.
30. **Physics: ponding.** Snow and water collect in the sag; add ponding so a sagging canopy loads itself, a common real failure.
31. **Look: the cables and posts respond.** Cables and posts never move or fail; show the cable sag change as the fabric lets go.
32. **Film: show the fabric's two directions.** A small inset of warp and weft arrows explains why tears run in straight lines.
33. **Physics: wind flutter after the tear.** Wind is a static pressure; add a gust time history so the hanging flaps move.

## Plate press (`src/engine/press-brake.ts`, `src/studio/plate.ts`)

34. **Film: camera that keeps the die clear.** Late in the push-in a press column crosses in front of the die; move the path off the column.
35. **Physics: smooth the punch-force reading.** It is noisy frame to frame; report a filtered force (the same filter the press uses for its stop) beside the raw one.
36. **Look: plastic strain colour on the sheet.** Show where the steel yielded; the readout says 6.7 % plastic strain but the sheet looks uniform.
37. **Physics: springback.** Show the angle under load and after the punch lifts, with the difference called out.
38. **Physics: a 3D sheet, not one swept section.** The model solves one plane-strain section; edge effects and twist are missing. A shell model across the width would show them.
39. **Physics: cracking at a tight radius.** Add a forming limit so a too-small die opening cracks the outer fibre, a failure the film could show.
40. **Film: a force-stroke plot beside the press.** The S-shaped force curve is the engineering story of a bend; draw it live.
41. **Look: tooling contact marks.** Draw the line of contact on the sheet where the punch and die touch.
42. **Film: compare two materials.** S355 beside aluminium 6061 at the same setting shows different springback in one shot.
43. **Look: the hydraulic motion.** The ram moves but the cylinders and gauges do not; animate the pressure gauge from the punch force.
44. **Physics: bottoming and coining.** Only air bending is modelled; add bottoming so the force spike at full stroke can be shown.
45. **Film: a section cut-away.** Show the plane-strain section the model solves, in a small inset, so the claim "one section" is visible.

## Glass impact (`src/studio/material-labs/glass-*.ts`, `src/engine/plate.ts`)

46. **Physics: the bob stays in contact.** The bob touches the glass for about 2 ms and keeps about 82 % of its energy; model the shards still in the frame pushing back (two-way contact) so the pane slows the bob.
47. **Physics: shards push held glass.** Released shards and the held glass are one-way; make it two-way so falling shards knock loose glass from the frame.
48. **Physics: finer fragments near the impact.** Cells are 8–14 cm; real annealed glass makes small splinters near the impact point. Refine the cells there.
49. **Physics: a Hertzian cone at the contact.** Not modelled; a small cone of crushed glass under the bob would read as real.
50. **Film: super slow motion of the crack front.** Cracks run at up to 1,466 m/s; show the first 2 ms at ×0.001 so the radial cracks are seen spreading.
51. **Look: the bob's reflection.** The steel bob's reflection is coarse and banded at 4K; raise its environment map resolution.
52. **Look: shard thickness and edges.** Draw the 8 mm edge of each shard with a bright bevel so shards read as glass, not flat tiles.
53. **Look: refraction and green edge tint.** Annealed float glass looks green on edge; use thickness-based tint.
54. **Look: glints and fine glass dust.** Add small particles at crack faces as they open.
55. **Film: laminated beside annealed.** The lab already has laminated (it cracks and holds); a split screen sells the difference.
56. **Film: tempered dicing.** Tempered already dices completely; a second impact shot would show the safety-glass contrast.
57. **Physics: concentration factor from a source.** The hole-edge factor 1.77 was used from memory; fetch the plate-with-hole bending solution and confirm it.
58. **Physics: the crack-path formula from a source.** Confirm the Erdogan–Sih expression against the paper.
59. **Physics: speed.** Edge strike now takes 19 ms a tick and the refined grid up to 65 ms; profile the short-step loop.
60. **Look: shards bounce and settle on the tray.** Up to 30 mm of transient sink into the tray is allowed; tighten Box3D contact for thin shards.
61. **Film: a crack-map inset.** The reviewer's coloured crack map explains the pattern; show it beside the pane.

## Flume (`src/studio/material-labs/liquid-*.ts`)

62. **Physics: finer grid.** 0.125 m cells make a blocky surge; use 0.0625 m in the film's window.
63. **Look: foam and spray at the posts.** The surge hitting the posts has no white water; add foam where the surface breaks.
64. **Film: compare with a measured dam break.** Overlay the surge front position on published dam-break measurements (fetch them) to show the model's accuracy.
65. **Look: velocity colour on the surface.** Show speed so the bore is visible.
66. **Look: caustics on the flume floor.** Light through the moving surface would make the water read as water.
67. **Physics: force on the posts.** Report the drag on each post as the surge passes.
68. **Film: frame the gate.** The gate's handwheel sat under the title in a first pass; keep the gate clear and visible as it lifts.
69. **Look: the gate's motion.** Show the gate lifting rather than vanishing.
70. **Physics: turbulence at the posts.** Add a wake behind each post.
71. **Look: wet walls.** Darken the flume walls where water has been.

## River (`src/studio/material-labs/liquid-*.ts`)

72. **Physics: sediment transport.** It is a gravel bed; let the flow move gravel at Shields' threshold.
73. **Film: frame the outlet.** The rig's downstream end sits close to the readout; widen the shot.
74. **Look: flow arrows or floating tracers.** Make the meander's faster outside bend visible.
75. **Film: compare with a measured flume.** It says "not compared with a measured flume"; find one and compare.
76. **Look: depth colour.** Show shallow and deep parts of the bed.
77. **Physics: wet/dry fronts.** Show the water advancing onto the dry bed at the start.
78. **Look: caustics and ripples.** As for the flume.
79. **Physics: vegetation drag on the banks.** The banks are planted but apply no drag.
80. **Film: a flood case.** Raise the supply so the river overtops its banks.
81. **Look: rocks' wakes.** Show the wake behind each rock in the bed.

## Whole film

82. **Sound.** The film has no audio: add a sound design (creak, snap, glass, water) driven by the model's events, plus music.
83. **Voice-over or on-screen narration.** One line per scene telling what the physics shows.
84. **Event callouts.** An arrow and a short label at the moment each model event happens ("backstay ruptures", "first yarn tears").
85. **Live plots.** A small time-history graph per shot (cable force, yarn stress, punch force, contact force).
86. **Render every shot on the GPU.** The 1080p cut mixes software and GPU renders; render all shots on the same GPU for one look.
87. **Temporal anti-aliasing.** Shots use FXAA; TAA or supersampling would clean thin cables and hangers.
88. **Motion blur.** Fast motion (falling tower, shards) strobes at 24 fps; add shutter blur from the model's velocities.
89. **Depth of field.** Draw the eye to the failing member.
90. **Consistent colour grade.** The six Studio scenes have different exposures; grade them to one look.
91. **A 60 fps version.** Smoother motion for web and product pages.
92. **A 9:16 vertical cut.** For social video: each scene re-framed.
93. **A 15 s and a 30 s cut.** Bridge, glass and canopy only.
94. **Subtitles.** The captions are burned in; add a subtitle track and a version without burned-in text.
95. **A stronger opening.** Open on the bridge falling, then the title.
96. **A proof card that matches the scenes.** The proof card's "58 joints" refers to mechanisms no longer shown; use the six scenes' own figures.
97. **A call to action with a link.** Close on where to try the Studio.
98. **Interactive web version.** Each shot as a page where the viewer can change the load and see the result.
99. **Real reference footage beside the model.** Licensed footage of a real fabric tear or glass impact test beside the model's.
100. **Claims inside the video.** A short end card with the sources (Nanfang'ao, EN 12600, EN 1991-1-3) so viewers see the inputs are real.
