# Getting Facet onto TestFlight and the App Store — your steps

Everything technical is ready: the cloud build (`.github/workflows/ios.yml`) makes and tests the app on a GitHub Mac on every push. What's left needs your Apple account, so only you can do it. Steps marked **(you)** involve signing in, paying or entering keys.

## 1. Apple Developer Program **(you)**
- https://developer.apple.com/programs/enroll — $99/year. Enrol as an **Individual** (simplest; your legal name shows as the seller) or as an organisation (needs a D-U-N-S number, takes longer).
- Approval usually takes a day or two.

## 2. Register the app's ID **(you)**
- developer.apple.com → Certificates, Identifiers & Profiles → Identifiers → + → App IDs → App.
- Bundle ID (explicit): `io.github.galaga2001.facet`, description "Facet". No capabilities needed.
- This ID is permanent once the app is published. If you'd rather use your own domain (e.g. `com.yourname.facet`), say so before this step and I'll change it in `capacitor.config.json` and the Xcode project.

## 3. Create the app in App Store Connect **(you)**
- https://appstoreconnect.apple.com → Apps → + → New App: platform iOS, name (see `listing.md` — "Facet" alone is taken), language English, bundle ID from step 2, SKU e.g. `facet-ios`, full access.

## 4. Make an API key for the cloud build **(you)**
- App Store Connect → Users and Access → Integrations → App Store Connect API → Team Keys → generate, role **Admin** (needed so Xcode can create the signing certificate in the cloud).
- Download the `.p8` file (Apple only lets you download it once). Note the Key ID and the Issuer ID.
- Your Team ID is on developer.apple.com → Membership.

## 5. Give the keys to GitHub **(you)**
github.com/galaga2001/facet-viewer → Settings → Secrets and variables → Actions → New repository secret:
| Name | Value |
|---|---|
| `APPLE_TEAM_ID` | Team ID |
| `ASC_KEY_ID` | Key ID |
| `ASC_ISSUER_ID` | Issuer ID |
| `ASC_KEY_P8` | the whole text of the .p8 file, including the BEGIN/END lines |
Secrets are never shown in logs and aren't available to other people's forks, so this is safe on a public repo.

## 6. First TestFlight build
- GitHub → Actions → iPhone app → Run workflow (leave "testflight" ticked). Or tell me and I'll start it.
- ~10 minutes later the build appears in App Store Connect → TestFlight (Apple processes it for 5–30 min).
- Install the **TestFlight** app on your iPhone, add yourself under TestFlight → Internal Testing, and install Facet.

## 7. Before submitting for review
- Privacy policy: review `privacy-policy.md` (your name/contact go in it), then it gets published on the site as `privacy.html`.
- Listing: `listing.md` (name, subtitle, description, keywords, categories, age rating, "Data Not Collected").
- Screenshots: the cloud build already produces iPhone 6.9" ones; iPad 13" ones too (artifact "simulator").
- Review notes: `review-notes.md`.
- Export compliance: already answered in the app (`ITSAppUsesNonExemptEncryption` = NO), so Apple won't ask each build.
- EU: App Store Connect asks whether you're a "trader" (EU Digital Services Act). A free app with no in-app purchases can say **not a trader**. If you charge later, traders must publish an address and phone number — or leave the EU storefronts out.
- Get the IP-lawyer check you were planning before charging money (reverse-engineered file formats, trademark use in the description).

## Later: charging money
Paid features inside the app must use Apple's In-App Purchase (Apple keeps 15% under the Small Business Program). Printing is hidden in the App Store build for now (`PRINT_IN_APP` in `app/app.js`); the website keeps it.
