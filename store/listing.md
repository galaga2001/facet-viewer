# App Store listing — draft (2026-12-05)

Not on the website (but the repo is public, so it's readable on GitHub). Fill these into App Store Connect when the app record exists.

## Name
App Store names must be unique and "Facet" alone is taken (Facet Labs' jewellery app, Facet Inc.'s video chat).
The name under the icon stays **Facet** (`CFBundleDisplayName`); the store name can differ. Options (30 chars max):
- **Facet: CAD Viewer** (recommended)
- Facet 3D: CAD & Mesh Viewer
- Facet — Part & Assembly Viewer

Never put SOLIDWORKS, Fusion or Bambu in the name, subtitle, icon or keywords (App Review guideline 2.3.7; trademarks).

## Subtitle (30 chars)
Open CAD parts on your phone

## Promotional text (170 chars, can change any time)
Open parts and assemblies straight from Files, Mail or Google Drive. Measure, section, explode and export, all on your phone, with your files never leaving it.

## Description
Facet opens 3D CAD files right on your iPhone or iPad — no account, no upload, no conversion step.

OPEN WHAT YOU ALREADY HAVE
• SOLIDWORKS parts and assemblies (.SLDPRT, .SLDASM), including assemblies on their own and Pack and Go zips
• Fusion designs (.f3d, .f3z), with components in place
• STEP, IGES and BREP models
• STL, OBJ and 3MF meshes
Open from the Files app, Mail, Messages, Google Drive or any app's share sheet with "Open in Facet".

LOOK CLOSELY
• Smooth touch navigation, view cube and standard views
• The colours from the original design
• Parts list with hide, isolate and see-through
• Measure distances, angles and hole diameters
• Section views and exploded views
• Open a single part from an assembly

SHARE AND MAKE
• Bill of materials, saved as CSV or copied to a spreadsheet
• Move and rotate parts
• Export STL, 3MF (with colours) or STEP for printing and sharing

PRIVATE BY DESIGN
Files are read on your device and never sent anywhere. No account, no ads, no tracking. Recent files stay on this device.

Works on foldables: the parts list and the model each get their own screen when it's open.

SOLIDWORKS is a trademark of Dassault Systèmes. Fusion is a trademark of Autodesk, Inc. Facet is not affiliated with or endorsed by either company.

## Keywords (100 chars, commas, no spaces)
cad,viewer,sldprt,sldasm,step,stl,3mf,f3d,iges,3d,model,assembly,part,engineering,bom,measure

## Categories
Primary: Graphics & Design. Secondary: Productivity.

## Age rating
4+ (no objectionable content; answer "None" to every question). No unrestricted web access (the app only opens its own pages).

## App Privacy ("nutrition label")
Data Not Collected. Reasons: no analytics, no accounts, no ads; files are processed on device; recent files are stored only on device.
The STEP/IGES reader is downloaded from jsDelivr (a public code CDN) the first time it's needed; that's a plain file download with no identifiers, which is not "collection" under Apple's definitions, but it is mentioned in the privacy policy.

## URLs
- Privacy policy (required): publish `store/privacy-policy.md` as a page, e.g. https://galaga2001.github.io/facet-viewer/privacy.html
- Support URL (required): e.g. https://github.com/galaga2001/facet-viewer/issues, or a small support page with a contact address

## Price
Free. (In-App Purchase can be added later without a new app.)

## Screenshots
Required: iPhone 6.9" (1320 × 2868 portrait — the cloud build's simulator already makes these) and, because the app also runs on iPad, iPad 13" (2064 × 2752). Up to 10 each; 3–5 is typical:
1. An assembly with colours (opening screen)
2. Parts list + isolate
3. Measure (hole diameter)
4. Section or Explode
5. Export / "Open in Facet" from Files
