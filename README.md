# Facet — iPhone SOLIDWORKS viewer (working name)

Opens real `.SLDPRT` / `.SLDASM` files directly on the phone. No SOLIDWORKS, no conversion step, no upload: files are read in the browser.

## Folders
- `app/` — the web app (no build step). `index.html` + `app.js` (UI) + `viewer.js` (three.js 3D view) + `swfile.js` (SOLIDWORKS file reader). `samples/` holds the Tricorder assembly used as the opening sample.
- `proof/` — the original Python decoders and renders that proved the format (2026-12-04).

## Live site
https://galaga2001.github.io/facet-viewer/ — public repo https://github.com/galaga2001/facet-viewer.
Every push to `main` redeploys (`.github/workflows/pages.yml` wraps `app/index.html` with a doctype and publishes `app/`).
After changing app files, bump `VERSION` in `app/sw.js` so installed phones pick up the update.
The same `app/` also publishes as a claude.ai artifact (that host adds its own page skeleton).

## Run locally
`python -m http.server 8765 --directory app` then open http://localhost:8765 (also in `.claude/launch.json` as `facet-viewer`).

## v1 features
1. Open a part, an assembly on its own, an assembly + part files, or a Pack and Go `.zip` (Files app / Google Drive / drag-drop).
2. Touch navigation: drag to orbit, pinch to zoom, two fingers to pan, double-tap a part to zoom to it, double-tap empty space to fit; Fit / Iso / Front / Top / Right buttons.
3. Parts list: search, tap to select (selected part glows through anything in front of it), eye to hide/show.
4. Part card: Zoom, Hide, Isolate, See-through; part number, description, all custom properties, SW material, size in mm, qty.
5. Recent files with the file's own SOLIDWORKS thumbnail, kept on the device.

## v3 tools (2026-12-04)
- **Real colors**: SOLIDWORKS appearance colors per part/instance; Views panel toggles to one color per part.
- **Measure**: tap a corner (snaps within 14 px), flat face or hole. Gives Ø/R for round faces, and between two picks: distance, ΔX/ΔY/ΔZ, gap between parallel faces, angle between faces, center-to-center for parallel holes, center-to-face. Uses `classifyFace()` in viewer.js (normal-covariance eigen test + circle fit through the face's vertices, which lie on the true surface).
- **Section**: Front/Top/Right plane, depth slider, flip; cut faces filled (back faces drawn flat in `--cut`).
- **Explode**: spread slider (radial from assembly center), "Put back together".
- **Move** (part card > Move): drag arrows / rings. "What moves": This part, Subassembly (the part's innermost one; tapping a subassembly row in the parts list while moving picks that one, e.g. an outer one), or Whole assembly / All parts — everything moves together and keeps its relative places. Checked on VCNC-000 (9 nested subassemblies, 141 parts).
- **BOM**: grouped by part, qty, part no., description, material; tap a row to highlight every instance; Copy CSV.

## Other file types (2026-12-04) — `app/formats.js`
- **STEP / IGES / BREP**: OpenCascade compiled to WebAssembly (`occt-import-js@0.0.23`, ~7.6 MB wasm from jsdelivr, loaded only when a CAD file is opened, run in a Web Worker). Keeps the assembly tree, names, colours and the real B-rep faces, so Measure works exactly as on SOLIDWORKS files. Units come from the file (read as metres).
- **STL / OBJ / 3MF**: meshes have no faces, so `meshFromSoup()` welds corners and splits the triangles into smooth regions at edges sharper than 22°. Each flat face, hole wall or fillet becomes one region: Measure finds holes (Ø3.0 / Ø5.0 mm checked on an STL), normals are smoothed inside a region only.
- STL and 3MF are treated as Z-up (printing) and turned to the viewer's Y-up; OBJ stays Y-up. STL/OBJ have no units → read as mm (the app says so).
- 3MF: own reader (core + production extension: components in `3D/Objects/*.model`, transforms, `basematerials` colours, Bambu/Prusa object names from `Metadata/model_settings.config`). three.js's 3MFLoader fails on Bambu Studio files.
- **Fusion 360 `.f3d`**: not readable yet; the app tells users to export STEP from Fusion. Needs a sample .f3d to research (stores Autodesk ShapeManager B-rep; no known display mesh).
- Several files at once are laid out in a row; SOLIDWORKS files opened with other types: only the SOLIDWORKS ones are shown.

## Mates (research only; removed from the app 2026-12-04)
Robert wants to manipulate a mated assembly the way SOLIDWORKS does, not this per-part version, so the feature was taken out. The code is in commit 3a39a1f (`swfile.js readMates()`, face numbers in `decodeDisplayList`, `app/mates.js`); the byte layout below still holds.
- Stored in `Contents/Config-0-MatesList` (object archive). Per mate: class written out the first time a type appears (`moMateConcentric`, `moMateCoincident`, `moMateLimitDistanceDim_c`, `moMateLimitPlanarAngleDim_c`, `moMateLock_c` ...), then a 2-byte reference that differs per file (`08 80`, `0c 80`; read from the first mate) and the name (`ff fe ff len` UTF-16). Later mates of a type only reference the class, so the type falls back to the default name prefix.
- Each mated face: face number (int32) at −32 from its id string (`moEndFaceSurfIdRep_c,32,1,0,` + newline), the id string, `0a 00 01 00 00 00`, then the component (`Pin-1@Asm`). Plane refs: `Right Plane@Pin-1@Asm`; the assembly-plane side of such a mate is not named (assumed: same-named assembly plane).
- Face numbers in parts: each face's id string is written twice right AFTER its DisplayLists block; the copy with int32 N (the 32/40 in the string) at −16 has the face number at −8. The assembly's FaceTessellations copy has no numbers, so faces there match by id string (unique within simple parts).
- Distance / angle value: the mate's dimension name (`D1`) + 22 bytes = float64 value (m or rad); then a tolerance record: type 3 = limits stored as +up / −down offsets from the value.
- Move follows mates (Views > Move > Mates: Follow / Ignore): coincident/distance planes block sliding off and tilting, concentric keeps the part on its axis, limit distance/angle stop at the range (signed, so a part can't pass through), lock holds it, the first part is fixed. Each part moves alone with the others held still. Checked on `proof/mates/MT-000` (built by `build_mate_test.py`) and VCNC-200 Y axis (27 mates incl. "Y position" 0..457 mm).
- Not yet: moving a subassembly as one, mates to parts inside subassemblies, gear/cam/slot/width and other mechanical mates (listed as "not followed yet"), chains (moving one part dragging its mated neighbours).

## Print bridge (home PC) — `bridge/`
Goal: start Bambu prints from the phone while the printer stays in cloud mode. The bridge runs on the always-on PC next to Bambu Studio.
- `test_sd_upload.py --auto` (proven 2026-12-04): finds the printer by SSDP, uses the access code Bambu Studio saved, reads status over LAN MQTT (read only), uploads to the SD card over FTPS 990. Prints are then started from Bambu Handy's SD list.
- `facet_bridge.py` step 1, slicing (2026-12-05): `python facet_bridge.py slice model.3mf [--process ..] [--filament .. per AMS slot] [--bed ..] [--set key=value]` → `.gcode.3mf` + time / grams / plate picture. `presets` lists what fits the printer. Uses Bambu Studio's own command-line slicer (2.x) with presets from `%APPDATA%/BambuStudio` (`system/BBL` + `user/<id>`), flattened through `inherits` and `include`. The slicer pairs printer and process by base preset: a built-in preset must be passed as `from: system`, a user one with `inherits` = its built-in base (else exit −17 "not compatible"). Defaults = Robert's P1S ABS setup (0.20mm Strength, PolyLite ABS, Textured PEI, top ironing). Checked on a test block, Robert's own presets and a 3MF exported by the app.
- `bridge_server.py` step 2, service + pairing (2026-12-05): `serve` listens on 127.0.0.1:8780 only; `tailscale serve --bg 8780` publishes it as `https://<pc>.<tailnet>.ts.net` to the tailnet (needs Serve/HTTPS allowed once on the tailnet; the app is an HTTPS page so plain http is blocked). `pair` opens a QR page for a one-time code (10 min) → link `…/facet-viewer/#pair=<base64 {u,c,n}>`; the app trades it for its own key (stored on the PC as SHA-256 only). API: `GET /api/hello`, `POST /api/pair`, then with `Authorization: Bearer`: `GET /api/status` (PC, Studio found, printers heard by SSDP), `GET /api/presets`, `POST /api/slice?name&process&filament&bed&set=k=v` (body = model) → job with plates (time, grams), `GET /api/jobs/<id>/plate_N.png`, `DELETE /api/device`. CORS only for the app's own origins. `install` copies to `~/FacetBridge/app`, adds a Startup entry, starts it, runs tailscale serve. Data + log in `~/FacetBridge` — NOT AppData: the Microsoft Store Python silently redirects AppData writes into its package folder (child processes are not redirected, so the Startup .vbs is written through PowerShell).
- App: part card > **Print**: connect (pairing link or QR), This part / Whole model, quality, filament, plate, supports → Slice on my PC → time, grams, plate picture. Sends the model as the app's own 3MF (Z-up on the plate).
- AMS + printer status (2026-12-05): `/api/status` reads the printer's full report over LAN MQTT 8883 (read only: subscribe + pushall, `test_sd_upload.printer_report`), cached 20 s, using Bambu Studio's saved access code (memory only). Returns state, job, %, minutes left, and each AMS slot / external spool (type, colour, sub-brand, `tray_info_idx`) matched to a filament preset by `filament_id` (prefers `@BBL <model>`, else Generic <type>). Slicing takes `color=#RRGGBB` (sets `filament_colour`). Works while the printer is printing.
- Build plate (`app/plate.js`, 3D since 2026-12-05): three.js scene of the 256 mm plate (grid, kept-clear corner, front lip) with the parts. One finger on a part slides it across the plate (drag plane at the grab height); one finger on empty space orbits (OrbitControls, Z up, kept above the plate); two fingers zoom/pan; holding a part + twisting a second finger turns it (5° steps). Our pointerdown listens on the canvas's parent in the capture phase so it can claim a touch before OrbitControls sees it; a second finger during an orbit never grabs a part. Buttons: 3D / Top views (framed to fit any screen shape), Turn 90°, Lay flat (next tapped face goes down: item `tilt` matrix, footprint + base recomputed), As modelled, Arrange (shelf packing, biggest first, centred), As assembled / Separate parts. Selected = blue footprint on the plate. Placement = T(x,y)·Rz(rot)·base·tilt·(Z-up mm). Checked: hood laid on a face, moved, turned 90° → sliced at exactly the shown place. **Lay all flat**: per part, triangle normals are bucketed by area; for the top 24 directions, contact = area of faces on the part's outermost plane in that direction (within 0.15 mm, normal within ~5°); most contact wins, within 5 % the lower pose; then `_squareYaw` turns the footprint's minimum-area rectangle square to the plate (long side along X). **Arrange** = skyline bottom-left packing of footprint rectangles (each tried turned 90°), kept-clear corner as an initial step; what fits is centred (unless that hits the corner), what doesn't is parked to the right of the plate and NOT sliced (`onPlate()`). Tricorder: all 46 fit as modelled; laid flat they need 1052 cm² vs 655 cm² of plate, 9 fit (83 % of the plate used).
- Plate look (v20): the 3D view fills `#plateBlock` (edge to edge on the open Duo's other screen); controls float over it as see-through blurred pills (`.pov-*`: Assembled/Separate top-left, 3D/Top top-right, tools + status note at the bottom). `view()` frames by projecting the plate corners and panning/dollying until the plate is centred and fills 90 % × 72 % of the view. Black flicker while orbiting was z-fighting: the dark bed's top was 0.02 mm under the plate surface; now the plate is one slab with its top at z = 0, the bed top at −1, grid/marks lifted, and the camera near/far follow its distance (near = dist/25).
- Foldable sizing: Safari doesn't report the fold, so a window ≤ 1100 px long side and ≥ 560 px short side (open Duo 951 × 669) splits in exact halves (`--pane-w` = w/2, `--pane-h` = h/2); tablets/desktop keep the 34 % pane. The Print screen uses the split even when the parts list is hidden (`applyLayout` treats an open, paired Print sheet as docked; `layoutBusy` guards placePlate ↔ applyLayout). 46 parts: 48 ms to build, 1.4 ms per frame. `window.facetPlate` for console debugging. Red outline = off the plate or in the P1S's kept-clear front-left corner (0–18 × 0–28 mm). Slicing sends `to3MF(placedBodies, { placed: true })` with `arrange=0`, so the slicer keeps the layout. Checked: hood dragged to (70, 190) and turned 90° slices there. Note: P1S G-code Y is 2 mm below plate Y (`extruder_offset = 0x2` in the machine profile), and ABS gets an automatic brim.
- Plate on iPhone + open Duo (2026-12-05): iOS Safari cancels pointer drags inside a scrolling sheet unless the canvas also calls `preventDefault()` on `touchstart`/`touchmove` (`touch-action: none` alone is not enough), so plate.js does both; touches within ~22 px of a small part pick it; lifting one finger of a twist carries on as a drag. Open Duo: `placePlate()` moves `#plateBlock` into `#plateStage` and sets `<html data-printing data-paired>` — split: settings dock in the left pane, plate fills the right screen; stack: plate on the top screen, settings below the fold; no scrim. `sizePlate()` sets `--plate-size` to the largest square that fits. Closed: back in the sheet.
- Next: upload of the sliced plate to the SD card and a "Send to printer" button (only while the printer is idle); multi-plate when parts don't fit; lay-flat.

## iPhone Duo layouts (2026-12-04)
Duo screens: closed 466×678 pt (DPR 3); open 951×669 landscape with the fold running top to bottom, or 669×951 upright with the fold as a horizontal band.
`app.js applyLayout()` picks one of three layouts (`<html data-layout>`):
- `phone` — closed Duo and ordinary phones: floating toolbar, bottom sheets; the 3D picture slides up so the model stays centred above the part card.
- `split` — open Duo in landscape (also sideways phones, tablets, desktop): parts + card in a left pane (~34% wide, left thumb), model on the right clear of the fold, view buttons down the right edge (right thumb).
- `stack` — open Duo upright or half-folded: model above the fold, below it the toolbar plus parts list and part card side by side.
If the browser exposes the fold (`window.viewport.segments`), the pane snaps exactly to one side of it. Opening/closing the phone re-frames the model.
Not verified on a real Duo yet; Safari's fold support is unknown.

## File format (verified on 440 parts + 50 assemblies, SW 2010 & 2021 saves)
- Sections: marker `14 00 06 00 08 00`, then at +14 `u32 compSize, u32 rawSize, u32 nameLen`, name bytes rotated left 4 bits, raw deflate data. A name can repeat; the copy that inflates to `rawSize` is the live one.
- `Contents/DisplayLists`: blocks `int32 (12, 100, k, N)` + N×xyz float32 (metres), then the same header + N normals. The int32s just before the vertices are triangle-strip lengths that sum to N.
- `swXmlContents/COMPINSTANCETREE` (assemblies): XML with files, instances, `swTransform` = 16 numbers, row-vector 4×4, translation in the last row.
- `FaceTessellations/Directory` + `FaceTessellations/000-000-00n`: the assembly's own copy of each unique part's mesh, same block format. Directory entries = component name `Part-1@Asm`, 8-byte id, chunk name (empty for repeat instances). Record starts 4 bytes before the id in the chunk. This is why an `.SLDASM` opens alone.
- `docProps/custom.xml` custom properties, `swXmlContents/MATERIALTREE` material + swatch colour, `PreviewPNG` thumbnail.
- Each DisplayLists block is one B-rep face (its id string, e.g. `moShellSurfIdRep_c,75,...`, sits just before it).
- Appearance colour: a visual-properties record = class tag (inline `moVisualProperties_c`, or a `0x80nn` class reference) + `R G B 00` + `00000000` + (`c0c0c000`|`00000000`) + an `ff fe ff` string. In a part, the first record in DisplayLists is the part colour.
- Assembly `Contents/DisplayLists` has a section per instance starting with the UTF-16 name `Part-1@Asm`, then config, file path, the part's Description, then its colour record (repeat instances have no record; use instance 1 / the part file).

## Known gaps
- Files saved without display data (3 of 440 here: downloaded hardware + 1591C lid) can't show; the app says to re-save them.
- Pre-2015 files (OLE container) not supported yet. Face-level appearance overrides and textures not read (one colour per part). Only the active configuration. Sub-assembly transforms composed parent×child but untested (no nested assemblies in this drive).
- Measurements use the display mesh, not exact B-rep.

## Before selling
IP-lawyer review of the reverse-engineered reader; don't use "SOLIDWORKS" in the product name. Native App Store build without a Mac: wrap `app/` with Capacitor, build iOS in the cloud (Codemagic / GitHub Actions macOS / Expo EAS), Apple Developer Program $99/yr.
