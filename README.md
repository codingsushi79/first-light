# First Light — an astrophotography simulator

A desktop game (Tauri v2 + three.js) where you do astrophotography the way it's really done:
stand in a 3D field next to your rig, take the lens cap off, polar-align, focus, then sit at a
laptop running a full imaging OS (capture suite, planetarium, guiding, stacking, processing).

- **Real sky.** Every frame is simulated from real survey imagery (DSS2 / Mellinger via CDS
  hips2fits), so you can point at any object in the sky. Any SIMBAD name resolves (CDS Sesame).
- **Real physics.** Photon counts, QE, filters (incl. Hα/OIII/SII), Bortle sky glow, Moon,
  twilight, extinction, clouds, seeing, diffraction, defocus, coma, vignetting & dust, polar
  misalignment drift, periodic error, field rotation, read/shot noise, dark current, amp glow.
- **Anywhere on Earth.** The Atlas app shows NASA VIIRS night lights; pick any spot and its sky
  brightness is estimated from real satellite light data and the terrain from Blue Marble.

## Install

**macOS / Linux** — one line in Terminal:

```bash
curl -fsSL https://raw.githubusercontent.com/codingsushi79/first-light/main/install.sh | sh
```

**Windows** — one line in PowerShell:

```powershell
irm https://raw.githubusercontent.com/codingsushi79/first-light/main/install.ps1 | iex
```

The script picks the right build for your machine (Apple Silicon or Intel Mac, x64 Linux AppImage,
Windows installer) from the [latest release](https://github.com/codingsushi79/first-light/releases/latest).
Or download it from the releases page yourself. Builds aren't code-signed yet; the macOS installer clears
the download quarantine so the app opens normally.

## First night
A new career starts with an interactive tutorial that walks you through taking, editing and posting your
first photo. Finish it (or skip it) and you get **$1,000** to buy your first real gear.

## Scripts
The **Scripts** app automates a whole project — travel, gear, polar alignment, framing, focus, sequences,
flats/darks, stacking, processing and posting — in a few readable lines. “From current setup” turns what
you've configured into a script, and every image made by a script has a **Retake** button on StarShare.

```
site atacama
gear mount=observatory optic=petz_100 corrector=reducer08 camera=mono_6200
wheel L R G B
target "Orion's Sword" ra=84.537 dec=-3.946
wait dark
center
rotation 116
focus auto
light L 20s x120 gain=0
light R 60s x80 gain=0
flat L R x20
dark 20s x30 gain=0
pack-up
stack
process preset=LRGB sat=0.7 title="Orion's Sword"
```

## Planets, the Moon & lucky imaging
Real positions for every planet (JPL elements), Jupiter's four big moons with their shadow transits,
Saturn's rings at their true tilt, phases of Venus & Mercury, and a cratered Moon with real maria.
Planets need focal length: an SCT + **Barlow** + a **planetary camera** (AstroMart). In AstroCap →
**Planetary**, center the planet, watch it "boil" in Live view, then record a video (thousands of
millisecond frames). DeepStack → *Planetary videos* keeps the sharpest frames (lucky imaging);
PixelLab's **wavelets** bring the detail out. Low planets suffer atmospheric dispersion — use an ADC
or *RGB align*.

## New in 0.6: a living, shared sky
- **Real satellites.** The ISS, Tiangong, Hubble and the ~150 brightest objects in orbit fly on their real orbits
  (CelesTrak elements, refreshed every few hours). Mission Control → Tracker can switch on *every* Starlink and OneWeb
  satellite (~12,000) for realistically busy dusk skies, or turn real satellites off.
- **Trail rejection.** DeepStack finds straight streaks in every sub and masks them before integration, so even a short
  stack comes out clean. PixelLab can paint trails out of a finished image (scripts: `process … trails=on`).
- **Satellite hunt & flares.** Each night the Tracker posts a bounty for catching a named satellite in a frame during its
  pass, and predicts flares, when a solar panel glints several magnitudes brighter for a second.
- **Space-qualified cameras.** Research *Flight cameras*, then buy rad-tolerant CubeSat cameras, flight CMOS and sCMOS
  sensors, a 4K science CCD and a 150 MP focal-plane mosaic in AstroMart. In orbit they run colder, collect far fewer hot
  pixels, reject cosmic rays on-chip and rarely fail. Ground cameras in orbit can be killed by radiation.
- **Dark & Quiet Skies levy.** Every satellite brighter than mag 7 overhead pays a daily levy for the light it adds to the
  sky. Dark coatings and visors shrink it.
- **Contracts board.** Universities, museums and magazines pay for space-telescope data: deep images, narrowband,
  diffraction-limited work, each with a resolution, aperture and integration requirement and a deadline.
- **Servicing missions.** Robotic or crewed visits repair a dead bus, swap in a new camera (the old one comes home),
  add a filter wheel or re-boost a decaying orbit.
- **Debris removal.** Chaser spacecraft drag fragments of anyone's debris down. Cleaning other players' debris earns a grant.
- **Watch your launches.** Rockets fly from real pads (Cape Canaveral, Vandenberg, Starbase, Mahia, Kourou). Book a night
  launch and, if you're close enough, watch the plume climb from the field. Press **C** to label your satellites, the
  famous ones and your rockets in the sky.
- **Co-op space programme.** The host can open Mission Control to guests, who then research, design, launch, take
  contracts and run the space telescopes from their own laptops, spending the shared funds.
- **Leaderboards.** Most satellites, darkest fleets and cleanest operators, across all StarShare players.

## New in 0.5: satellites — your own space programme
Open **Mission Control** on the laptop (🛰 in the dock).
- **Research** a 51-node tech tree paid for with the money your photos earn: CubeSat buses (1U → 3U → 6U → 12U),
  ESPA smallsats, medium and large buses, up to Hubble-class and 4 m “Great Observatory” spacecraft — plus solar
  power, attitude control (magnetorquers → reaction wheels → star trackers → CMGs → Fine Guidance Sensors), radios
  (UHF → S-band → X-band → laser), propulsion, thermal control, telescopes, commercial payloads and launch contracts.
- **Design** spacecraft with live mass, volume and power budgets, downlink rate, pointing accuracy & jitter, sensor
  temperature, design life, unit cost and predicted brightness, drawn as a schematic.
- **Launch** on a rideshare, small, medium, heavy or super heavy-lift rocket. Pick altitude, inclination (sun-synchronous
  orbits precess correctly), orbital planes and Walker phasing; buy insurance or expedite the build; watch the launch
  webcast. Rockets fail sometimes.
- **Operate** the fleet: constellations deploy as a bright “train” and spread out, electric thrusters raise orbits,
  drag pulls low satellites down, satellites die, crowded shells cause collisions that make debris, and you can
  de-orbit at end of life. IoT, Earth-imaging and broadband payloads earn money (broadband needs big constellations).
- **A shared sky.** Every career satellite is registered with the StarShare server and orbits in *every* player’s sky:
  it glides across the 3D sky after dusk, flares when a panel catches the Sun, and streaks through other players’
  exposures — the more everyone launches, the more trails everyone gets (kappa-sigma stacking rejects them).
  Dark coatings and sunshade visors make yours fainter. The **Tracker** shows passes, ground tracks and a live sky plot.
  Sandbox launches stay in your own sky.
- **Space telescopes.** Put one of *your own* cameras on a satellite with a telescope — it flies with the satellite, so
  you no longer own it. Then image from orbit: no clouds, seeing, light pollution or moonlight, but Earth blocks the
  target for part of every orbit, the Sun and Moon must be avoided, cosmic rays pepper every frame (worse in the South
  Atlantic Anomaly), radiation slowly adds hot pixels, and the radio limits how many frames you can downlink a day.
  Frames land in Files → *Low Earth orbit* and stack like any others.

## New in 0.4: the observing field
- **Real-looking gear in 3D.** Every mount family is modelled: ball heads, star trackers on wedges, alt-az
  mounts, German equatorials with counterweights, harmonic mounts and observatory piers. Each comes in brand
  colours on a matching photo, aluminium, steel or carbon tripod. Refractors have dew shields and focusers,
  Newtonians have open tubes, spiders and side focusers, and SCT/Mak/RASA/RC tubes are drawn as they really
  are. The imaging train shows reducers, filter wheels, guide scopes and the EAF, and a USB cable follows the scope.
- **A real camp.** Roll-top table, laptop with keyboard, red lantern, thermos and star atlas, a camp chair
  (sit back and stargaze), gear cases and a power station when you own one.
- **Living scenery.** Rolling terrain, wind-swayed grass with dry palettes for deserts and mountains, new
  trees, a proper house with lit windows, a board fence and cars.
- **Binoculars (B)** with a twin-eyepiece view and zoom, a faint-star field and deep-sky glows (M31, M42, the
  Magellanic Clouds) whose visibility follows sky brightness. **Constellations (C)**, and a **green laser (L)**.

## New in 0.2 – 0.3
- **Real gear**: ~100 products from ZWO, Sky-Watcher, Celestron, Canon, Nikon, Sony, Samyang, Sigma, William Optics,
  Askar, Takahashi, iOptron, Rainbow Astro, Optolong, Antlia, QHY, Player One… AstroMart groups them by brand or type.
- **Meteor showers**: the real annual showers (Perseids, Geminids, Orionids…) with radiants and peak dates, plus sporadics —
  streaks across the 3D sky and, if you're lucky, across your frames.
- **Live stacking (EAA)** in AstroCap → Imaging: frames are aligned and averaged as you shoot.
- Delete individual frames (or multi-select with ⌘/Shift-click), stacks and published images.
- **Auroras** at high geomagnetic latitudes (nightly Kp index, storms), in the sky and in photos.
- **Sound**: wind, crickets, distant traffic, owls, shutters, mount motors, footsteps.
- **Logbook**: Messier checklist, planets, achievements (cash rewards in career), records.
- **Storage**: every file has a realistic size (raw frames, SER videos, 32-bit stacks). The laptop's
  SSD fills up — buy drives in AstroMart or free space in Files.
- **Global StarShare**: published images also go to a shared online gallery where players like,
  comment and buy prints (authors earn in-game money). Opt out in StarShare → My images.
- Compass and sky markers outside; Spotlight (⌘K), Notification Center (click the clock) and
  window snapping on the laptop; frames now render at 2048 px (Settings: up to 4096).

## StarShare server
`server/` is the global StarShare API (Vercel serverless function + Postgres) — shared images, everyone's satellites, debris clean-ups and the space leaderboards. Deploy it with
`vercel deploy --prod` from that folder after setting `DATABASE_URL` in the Vercel project; the
schema is created automatically. The game talks to `https://first-light-starshare.vercel.app`
(change `API` in `web/js/starshare-net.js` for your own deployment).

## Modes, saves and co-op
- **Career**: start with an old DSLR and $300; earn money from images and challenges.
- **Sandbox**: unlimited money, all gear unlocked, optional always-clear skies.
- Any number of save slots (main menu → New / Load). Esc opens the pause menu.
- **Co-op multiplayer**: host from the main menu (Multiplayer → Host) or in-game (Esc → Invite
  friends) and share the 6-letter room code. Friends join the host's night: same sky, same rig,
  avatars, chat. The host runs the simulation; guests' actions are sent to the host.
  Online uses PeerJS (WebRTC) — the public PeerJS server only introduces players.
  **LAN**: Host on LAN shows your IP; friends on the same network type it into Join (port 47800).

## Build from source

```bash
npm --prefix web install
npm --prefix desktop install
npm --prefix desktop run dev        # desktop app with live reload
npm --prefix desktop run build:mac  # → desktop/src-tauri/target/release/bundle/macos/First Light.app
```

`npm --prefix web run dev` runs the same game in a browser tab for quick iteration.
An internet connection is needed for sky imagery, catalogs and maps.

## Controls (outside)
Click to look around · WASD walk · compass & sky markers show the target and where the scope points · **E** interact (lens cap, grab & aim the rig, focus, polar bolts,
sit at laptop, sit in the camp chair) · **R** rig controls · **F** red headlamp · **B** binoculars (scroll to zoom) ·
**C** constellation lines & star names · hold **L** for a green laser pointer (co-op friends see it too) · **Tab** laptop ↔ outside.

## Data credits
CDS Strasbourg (hips2fits, Sesame, DSS2 color & Mellinger HiPS), NASA GIBS (VIIRS Black Marble,
Blue Marble), d3-celestial (Hipparcos-based stars, constellations, Milky Way outline).

## Releasing
Push a version tag and GitHub Actions builds macOS (arm64 + x64), Windows and Linux and publishes a release:

```bash
git tag v0.6.0 && git push origin v0.6.0
```
