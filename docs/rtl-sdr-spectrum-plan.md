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
