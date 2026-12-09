# Third-Party Notices

This repository contains original integration, rendering, demonstration, and
tooling code for the Box3D WebGPU AAA Physics Lab. It also integrates or
expects the following third-party software.

## Box3D

- Project: Box3D
- Author: Erin Catto and contributors
- Upstream repository: `erincatto/box3d`
- Default integration revision: `v0.1.0`
- License: MIT

The upstream Box3D source is **not bundled in this repository**. The release
does bundle a reproducible WebAssembly binary built from Box3D `v0.1.0`
(commit `8441b4a06d6d09dcfb0b0f704df4d847d1437b92`) with Emscripten 4.0.23.
`npm run fetch:box3d` and `npm run build:wasm` reproduce that artifact. Box3D
remains subject to its own upstream copyright and license; a copy is shipped
beside the binary in `public/box3d/BOX3D_LICENSE.txt`.

## Emscripten runtime and C library inside the WebAssembly

- `public/box3d/box3d.js` (and `box3d-mt.js`) is the JavaScript runtime that Emscripten 4.0.23 generates; the
  `.wasm` files link Emscripten's system libraries, including the musl C library.
- Emscripten: copyright the Emscripten authors; available under the MIT license and the University of Illinois/NCSA
  Open Source License (its `LICENSE` file states both).
- musl: copyright 2005-2020 Rich Felker and others; MIT license (its `COPYRIGHT` file).

The kit package ships the same `box3d.js` and `box3d.wasm` in its `wasm/` directory, with `BOX3D_LICENSE.txt` beside
them.

## three.js

- npm package: `three` 0.185.1; copyright 2010-2025 three.js authors; MIT license.
- Bundled into the Engineering Studio's build. The kit's `box3d-webgpu-kit/three` adapter imports nothing from it:
  it works on any object shaped like an `InstancedMesh`, and lists `three` as an optional peer dependency.

## NeDO cloth pilot

- npm package: `nedo-web-sim` 0.3.0, pinned exactly; Apache License 2.0.
- Implementation: <https://github.com/scottstts/NeDO-Web-Sim>.
- Original NeDO: Jingyu Zhou, Chenyang Zhou, Junjie Cao, Miles Macklin and Anka He Chen;
  <https://github.com/zhojyu/nedo>, source commit `df8f8945dabcc45cb35e5b664cddb71f00b40c61`.
- Bundled pretrained checkpoint: `2026-12-05.pt`, original SHA-256
  `2be06733c735120e89ad008b1a79e216290a3026db9b83d5cb6389e06b3c498f`.
- The dependency also credits DAT and separating-plane collision utilities from
  the Newton Physics Engine, copyright 2025–2026 The Newton Developers, Apache 2.0.

Only the opt-in NeDO pilot dynamically loads this dependency and its converted
weights. The existing calibrated cloth and the published kit do not use NeDO.
The site's build distributes the dependency's complete Apache license and NOTICE
at `licenses/nedo-web-sim.txt` and `licenses/nedo-web-sim-notice.txt`. Box3D's wrapper
and independent diagnostic checks are new integration code; they do not modify
the package's solver or checkpoint. See [docs/NEDO_CLOTH.md](docs/NEDO_CLOTH.md).

## Fonts

- Inter (`@fontsource/inter` 5.3.0), IBM Plex Mono (`@fontsource/ibm-plex-mono` 5.3.0) and Barlow Condensed
  (`@fontsource/barlow-condensed` 5.3.0), each under the SIL Open Font License 1.1 as declared by its package.
- The font files are bundled into the applications' builds; the license texts come with the npm packages.

## Phosphor Icons

- npm package: `@phosphor-icons/web` 2.1.2; MIT license. Bundled into the applications' builds.

## Dawn / node-webgpu validation dependency

- npm package: `webgpu` 0.4.x
- Project: `dawn-gpu/node-webgpu`
- Underlying implementation: Dawn and Tint
- Copyright: 2017-2025 The Dawn & Tint Authors
- License: BSD 3-Clause, as distributed by the installed package

This dependency is used only by the automated WebGPU validation scripts. It is
not included in the source archive; `npm ci` downloads the platform package and
its license text. The tests use Dawn's null backend, so shader, pipeline,
resource, and command validation do not require a physical GPU.

## Build and development dependencies

The package uses development tools including TypeScript and Vite. Those tools
and their transitive dependencies remain subject to the licenses distributed
with their respective packages. Run `npm install` to obtain them through npm.

## Poliigon-derived material atlases

The runtime includes derived KTX2 atlases built from material maps in the
user-supplied local Poliigon library. The curated source sets are:

- Weathered Concrete Wall Texture 10729
- Clean Galvanized Zinc Metal Texture 7184
- Woven Upholstery Fabric, Slate Blue 8447
- Large-Format Honed Stone Sidewalk Texture, Grey 11223

The full-resolution source packages are not copied into this repository. The
checked-in runtime derivatives combine resized albedo, normal, and roughness
maps into ASTC and RGBA8 KTX2 atlases. `scripts/build-poliigon-material-atlas.sh`
rebuilds those derivatives from a locally licensed asset library.

Poliigon assets remain subject to the license associated with the account that
downloaded them. Before redistributing a public fork, release archive, hosted
demo, or derivative texture, the distributor must confirm that their Poliigon
license permits that use. This notice does not grant additional rights to the
source assets or derived atlases.

## Browser platform APIs

WebGPU, WebAssembly, and browser APIs are platform interfaces and are not
redistributed by this repository.

## TurboQuant research references

The optional simulation-state codec in `src/compression/turboquant.ts` is an
independent implementation informed by the published algorithms in:

- “TurboQuant: Online Vector Quantization with Near-optimal Distortion Rate,”
  arXiv:2504.19874, by Amir Zandieh, Majid Daliri, Majid Hadian, and Vahab
  Mirrokni.
- “Fast-TurboQuant: A Multiplier-Free Online Vector Quantization Approach,”
  arXiv:2606.21448, by Pedro M. R. Pereira, Felipe A. P. de Figueiredo, and
  Rausley A. A. de Souza.

No source code from Google Research or any community TurboQuant implementation
is included. The research papers describe algorithms and remain subject to
their own publication terms.
