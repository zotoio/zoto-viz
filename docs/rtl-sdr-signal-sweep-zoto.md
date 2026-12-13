# RTL-SDR signal sweep — zoto (Sydney)

A one-shot wideband survey of what the local RTL-SDR dongle on the studio host \`zoto\` can actually hear, so future live RF views (beyond ADS-B in **RTL-SDR Airspace**) pick bands with real signal rather than noise.

## Capture

| | |
| --- | --- |
| Host | \`zoto\` (Sydney, receiver at −33.874, 151.206) |
| Captured | 2026-12-13 17:58:04 – 17:58:47 AEDT (UTC+11) |
| Dongle | USB \`0bda:2838\` Realtek RTL2838UHIDIR (RTL2832U), Rafael Micro **R820T** tuner, SN 00000001 |
| Antenna | the ADS-B antenna already on the dongle (no change for the sweep) |
| Tool | \`rtl_power\` (rtl-sdr), single pass (\`-1\`), crop \`-c 0.2\` |
| Wideband pass | 24 – 1766 MHz in four segments (24–400, 400–800, 800–1200, 1200–1766 MHz), 250 kHz requested / **~175 kHz** effective bins, gain **29.7 dB** (\`-g 30\`), 11,685 bins, ~28 s |
| Detail passes | FM 87.5 – 108.5 MHz @ 25 kHz (gain 20), VHF 118 – 175 MHz @ 25 kHz (gain 30) |
| Noise floor | median **−31.4 dB** (p10 −32.4, p90 −30.4); strongest bin −18.8 dB. Floor in the 25 kHz passes: −40.7 dB (FM), −36.9 dB (VHF) |
| ADS-B outage | readsb (spawned by \`zoto-viz-monitor\`) stopped for ~47 s; restored by a \`trap\` that restarts \`zoto-viz-monitor\` |

Levels are relative \`rtl_power\` dB (uncalibrated). SNR is the bin level minus a rolling 50 MHz median floor. A single pass is 512 samples per hop, so bursty signals (ADS-B pulses, PTT voice, LoRa) are under-sampled and look weaker than they are.

## Strong signal bands

Bands with at least one bin ≥ 6 dB over the local floor, strongest first.

| Band | Range (MHz) | Peak (MHz) | Peak dB | Mean dB | SNR (dB) | Likely Sydney service |
| --- | --- | --- | --- | --- | --- | --- |
| VHF Airband | 120.1 – 120.8 | **120.121** (25 kHz pass) | −20.1 | −23.8 | **17.1** | Sydney ATC AM voice (120.x MHz) |
| VHF 2 m / land mobile | 143.9 – 144.1 | 143.998 | −26.9 | — | 10.2 | defence/land mobile edge of 2 m amateur (144 MHz) |
| FM broadcast | 95.9 – 96.3 | 96.097 (25 kHz pass) | −30.1 | — | 10.5 | Sydney FM broadcast (96.1 MHz) |
| VHF Band III | 211.5 – 211.8 | 211.580 | −18.8 | −18.8 | 10.6 | VHF DTV channel 10 (209–216 MHz); a narrow carrier, not DAB+ (Sydney DAB+ is 9A–9C, 202.9–206.4 MHz) |
| VHF land mobile | 148.4 – 151.6 | 148.578 / 151.420 | −27.6 / −28.4 | — | 9.6 / 8.6 | VHF land mobile, paging |
| UHF military airband | 245.8 – 250.2 | 248.579 | −21.9 | −23.4 | 8.4 | 225–400 MHz military/satcom (24 bins wide) |
| VHF Airband (other) | 124.3 – 125.6 | 124.383 | −28.1 | — | 9.1 | Sydney ATC / ATIS (124–125 MHz) |
| FM broadcast (upper) | 104.0 – 107.8 | 106.466 / 104.912 / 104.103 / 107.691 | −33.3 … −36.1 | — | 7.4 … 5.8 | Sydney FM broadcast (104.1, 104.9, 106.5, 107.7 MHz) |
| VHF low band | 72.0 – 72.2 | 72.119 | −24.0 | — | 6.5 | VHF low-band land mobile |

Nothing rose above ~4 dB SNR from 400 to 1766 MHz with this antenna and a single pass — UHF TV (520–694), 700/850/900 MHz cellular, 915–928 MHz ISM and 1090 MHz ADS-B all average out to the floor (ADS-B is pulsed; readsb still decodes it fine).

## Strongest individual peaks

| # | Frequency (MHz) | dB | SNR (dB) | Pass | Likely source |
| --- | --- | --- | --- | --- | --- |
| 1 | 120.121 | −20.1 | 17.1 | VHF 25 kHz | VHF airband (Sydney ATC) |
| 2 | 211.580 | −18.8 | 10.6 | wideband | VHF Band III carrier (DTV channel 10 range) |
| 3 | 96.097 | −30.1 | 10.5 | FM 25 kHz | FM broadcast (96.1 MHz) |
| 4 | 143.998 | −26.9 | 10.2 | VHF 25 kHz | 144 MHz edge (defence / 2 m amateur) |
| 5 | 148.578 | −27.6 | 9.6 | VHF 25 kHz | VHF land mobile |
| 6 | 124.383 | −28.1 | 9.1 | VHF 25 kHz | VHF airband (ATC/ATIS) |
| 7 | 151.420 | −28.4 | 8.6 | VHF 25 kHz | VHF land mobile |
| 8 | 248.579 | −21.9 | 8.4 | wideband | UHF military airband / satcom |
| 9 | 246.690 | −22.0 | 8.2 | wideband | UHF military airband / satcom |
| 10 | 120.518 | −21.6 | 8.2 | wideband | VHF airband |
| 11 | 124.425 | −29.2 | 7.7 | VHF 25 kHz | VHF airband |
| 12 | 125.231 | −29.5 | 7.5 | VHF 25 kHz | VHF airband |
| 13 | 249.628 | −22.8 | 7.5 | wideband | UHF military airband / satcom |
| 14 | 106.466 | −33.3 | 7.4 | FM 25 kHz | FM broadcast (106.5 MHz) |
| 15 | 106.740 | −23.1 | 7.3 | wideband | FM broadcast (upper FM cluster) |
| 16 | 172.795 | −30.3 | 6.6 | VHF 25 kHz | VHF high-band land mobile |
| 17 | 104.912 | −34.1 | 6.6 | FM 25 kHz | FM broadcast (104.9 MHz) |
| 18 | 72.119 | −24.0 | 6.5 | wideband | VHF low-band land mobile |
| 19 | 131.232 | −30.7 | 6.2 | VHF 25 kHz | VHF airband (company / ACARS ~131 MHz) |
| 20 | 107.929 | −24.4 | 6.0 | wideband | FM broadcast (107.x MHz) |
| 21 | 125.549 | −31.1 | 5.9 | VHF 25 kHz | VHF airband |
| 22 | 104.103 | −34.9 | 5.8 | FM 25 kHz | FM broadcast (104.1 MHz) |
| 23 | 130.066 | −31.2 | 5.8 | VHF 25 kHz | VHF airband |

## Per-service summary (wideband pass)

| Range (MHz) | Service | Peak (MHz) | Peak dB | Mean dB | Peak − floor (dB) | Bins > 6 dB |
| --- | --- | --- | --- | --- | --- | --- |
| 24 – 30 | HF / 27 MHz CB/ISM | 24.594 | −28.7 | −30.2 | 2.7 | 0 % |
| 30 – 88 | VHF low band | 72.119 | −24.0 | −30.4 | 7.3 | 0.3 % |
| 88 – 108 | FM broadcast | 106.740 | −23.1 | −30.5 | 8.2 | 0.7 % |
| 108 – 118 | VOR / ILS | 117.405 | −27.6 | −30.6 | 3.7 | 0 % |
| 118 – 137 | VHF airband | 120.343 | −21.6 | −27.5 | 9.8 | 2.3 % |
| 137 – 138 | NOAA / Meteor sats | 137.199 | −28.6 | −29.1 | 2.7 | 0 % |
| 144 – 148 | 2 m amateur | 144.263 | −26.0 | −30.6 | 5.3 | 0 % |
| 148 – 174 | VHF land mobile / marine | 157.342 | −24.1 | −28.8 | 7.3 | 0 % |
| 174 – 230 | VHF Band III (DTV ch 6–12, DAB+ 9A–9C) | 211.580 | −18.8 | −29.0 | 12.6 | 0.3 % |
| 230 – 400 | UHF military airband / satcom | 248.579 | −21.9 | −30.5 | 9.5 | 2.1 % |
| 400 – 520 | UHF land mobile, 433 ISM, UHF CB | 448.743 | −29.6 | −31.4 | 1.8 | 0 % |
| 520 – 694 | UHF digital TV | 614.630 | −29.9 | −31.5 | 1.5 | 0 % |
| 694 – 960 | 700 / 850 / 900 MHz cellular, 915–928 ISM | 877.793 | −28.6 | −31.5 | 2.7 | 0 % |
| 960 – 1215 | DME / SSR 1030 / ADS-B 1090 | 1172.241 | −27.6 | −31.6 | 3.8 | 0 % |
| 1215 – 1766 | GNSS, L-band, 1800 MHz LTE uplink | 1227.964 | −27.3 | −31.6 | 4.0 | 0 % |

## Candidates for live zoto-viz views

1. **VHF airband 118–137 MHz**: the strongest and busiest band here (120.1 MHz sits 17 dB over the floor, with steady activity around 124–125 and 130–132 MHz). It's bursty push-to-talk, which suits the calm spring/fade graph physics. A "voice burst" ribbon or waterfall next to RTL-SDR Airspace would pair ATC chatter with the ADS-B traffic it is controlling.
2. **FM broadcast 88–108 MHz**: steady carriers that never drop out (96.1, 104.1, 104.9, 106.5, 107.7 MHz). Good for an ambient, slow-moving spectrum skyline; the existing \`spectrum_fm\` mode already targets this band.
3. **VHF Band III, 211.58 MHz**: one sharp, stable carrier. It makes a good calibration or "heartbeat" anchor for a spectrum view.
4. **UHF military airband 245–250 MHz**: a wide, persistent hump (24 bins). Worth a second, longer-integration look before building on it.
5. **915–928 MHz ISM (\`ism915\` mode)** and **1090 MHz**: flat on a single-pass power sweep with this antenna. Keep ADS-B on readsb (it decodes the pulses fine). An ISM view would need a 915 MHz antenna or rtl_433-style decoding rather than power bins.

## Caveats

- The tuner hit its upper limit at the top edge (\`[R82XX] PLL not locked!\` on the first hop of each pass), so treat bins above ~1760 MHz as unreliable.
- These are single 512-sample hops. Burst sources need \`rtl_power -i 10 -e 60\` style integration (a longer ADS-B outage) for an accurate occupancy picture.
- The dongle only has its ADS-B antenna, so bands far from 1090 MHz are attenuated. Absolute levels are not calibrated.

## Reproduce

Only one dongle is attached, and readsb holds it. Stop readsb, sweep, and always restore:

\`\`\`bash
trap 'systemctl --user restart zoto-viz-monitor' EXIT   # monitor respawns readsb
kill "$(pgrep -x readsb)"
for seg in 24M:400M 400M:800M 800M:1200M 1200M:1766M; do
  rtl_power -f "$seg:250k" -g 30 -i 1 -c 0.2 -1 seg.csv && cat seg.csv >> full.csv
done
rtl_power -f 87.5M:108.5M:25k -g 20 -i 1 -c 0.25 -1 fm.csv
rtl_power -f 118M:175M:25k   -g 30 -i 1 -c 0.25 -1 vhf.csv
\`\`\`

One \`-f 24M:1766M:250k -c 0.25\` call fails on this rtl-sdr build with \`Invalid sample rate: 0 Hz\`, which is why the sweep is split into segments.
