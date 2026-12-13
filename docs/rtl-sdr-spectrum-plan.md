# RTL-SDR Airspace — three spectrum views

Keep one plugin and one receiver. Select a view in **RTL-SDR Airspace → RF feed**,
or pass its feed ID to `set_airspace_controls` as `rfFeed`. ADS-B stays the default.

| View / feed ID | Activity source | How to read it |
| --- | --- | --- |
| Prism Choir · `spectrum_dab` | VHF Band III, 174–230 MHz. Digital radio multiplexes occupy broad, persistent blocks where DAB/DAB+ is on air. | A stained-glass rosette runs clockwise from 12 o'clock. Stronger bins extend the facets; a second outline holds recent peaks. |
| Afterglow Range · `spectrum_tv` | UHF 470–694 MHz. Terrestrial TV transmitters produce wide plateaus with gaps between occupied channels. | A sunset landscape stacks consecutive sweeps, low to high frequency from left to right. The brightest front ridge is now; distant ridges are older. |
| Pulse Loom · `spectrum_900` | 935–960 MHz. The common 900 MHz cellular downlink range carries persistent base-station signals and varying load where deployed. | Light threads run left to right, low frequencies at the bottom. Strength widens and brightens each strand; changes travel down the weave. |

## Build sequence

1. Extend the existing one-shot `rtl_power` collector, persisted feed selector and MCP schema. Sweep only the chosen band. Read relative power only: no demodulation, subscriber data, content, traffic counts or inferred station identities. Allocations and reception vary by region and antenna; a valid quiet sweep stays quiet.
2. Preserve narrow peaks across the **whole** sweep within the pack's 63-bin transport budget. Carry the selected band, sweep identity and source state to the renderer. Supply time-varying, band-specific demos when hardware, tools or the collector are unavailable. Never label those samples live or reuse another band's history.
3. Render three distinct full-stage instruments with view title, frequency scale, relative power cues and live/demo status. Hide the aircraft, Earth and location overlay for these views, respect reduced motion and release graphics resources on exit. Keep FM, ISM and the ADS-B camera path available.
4. Test command selection, parsing, simulation, persistence, MCP switching, frame packing, history and view changes. Validate the plugin and build the web app. On the running monitor verify each view after ten seconds with screenshots, WebGL samples, HUD, console and logs. Report hardware limitations separately from demo results.

## Using the views

Use the matching web build and plugin together: the pack supplies the sweep data and the host draws the instruments. In **VIEW**, pick **RTL-SDR Airspace**, open its cog and choose **RF feed**. For an unobstructed stage, toggle the optional feed and chat panels off with **F** and **C**.

For live measurements, connect an RTL-SDR with a suitable antenna, make `rtl_power` available on the monitor's `PATH`, start the monitor with `ZOTO_VIZ_PLUGIN_SERVICE=1`, and review and approve the plugin. The same dongle switches between `readsb` and spectrum sweeps. Virtual ADS-B locations do not move the physical receiver. Keep `ZOTO_VIZ_RTLSDR_FEED` unset to let the menu control tuning.

**LIVE** means a completed local sweep. **DEMO** means synthetic data, including while waiting for the first sweep. The peak readout is the approximate centre of the strongest displayed bin, not a calibrated frequency or power measurement. Relative power is normalized separately for each sweep.

## ADS-B: pilot and tower audio

1090 MHz ADS-B carries aircraft data, not voices. Civil pilot/tower voice uses a separate VHF airband (roughly 118–137 MHz). A single receiver cannot remain on both. To listen while tracking, use a direct, browser-playable stream you are authorized to hear, such as an airport feed or the audio output of a second receiver. Observe local listening rules and the provider's terms.

1. Choose **ADS-B 1090 MHz**, turn on **Sound** in the header, and open **ATC audio** next to the location badge.
2. Paste a direct HTTPS media URL (e.g. an MP3 stream, not a player web page) or a local receiver's `http://localhost:…` or `http://127.0.0.1:…` stream. Localhost refers to the browser's machine.
3. Press **Play** and adjust volume. Close the panel to keep listening. **Stop**, master sound off, leaving ADS-B or changing receiver stops playback. The browser contacts the source directly; the monitor does not proxy or save the URL in a profile.

The audio source is manually selected and may have its own delay. It is not synchronized to a callsign, and virtual locations do not automatically tune a tower.

## ADS-B: lights after dark

**Weather / sky → Night** previews the same lighting that fades in around local sunset in live weather mode. All three curved terrain layers use the [NASA GIBS](https://www.earthdata.nasa.gov/data/tools/gibs) **VIIRS Night Lights** 2016 composite (Suomi NPP, `VIIRS_Night_Lights`). The image indicates historically illuminated areas, not current population, individual lamp positions or live power outages. The warm color and fine highlights are illustrative. Tiles are fetched on demand and cached; missing data stays dark.
