/** Slot zero metadata shared by the sandbox pack and the host scenery. */
export const RS_META_INSTRUMENT = 30;
export const RS_META_SWEEP = 29;
/** Measured peak in MHz. 0 means the label should use the displayed bin centre. */
export const RS_META_PEAK_MHZ = 31;
export const RS_SPECTRUM_BINS = 63;
/** Sydney survey reference on VHF Band III. A scale mark, not a decoded station. */
export const BAND_III_HEARTBEAT_MHZ = 211.58;

export const instruments = [
  { id: 4, feed: "spectrum_airband", band: "airband", title: "Voice Ribbon", label: "VHF · AIRBAND", low: 118, high: 137 },
  { id: 5, feed: "spectrum_fm", band: "fm", title: "Carrier Skyline", label: "VHF · FM", low: 87.5, high: 108 },
  { id: 1, feed: "spectrum_dab", band: "dab", title: "Prism Choir", label: "VHF · BAND III", low: 174, high: 230 },
  { id: 2, feed: "spectrum_tv", band: "tv", title: "Afterglow Range", label: "UHF · TV", low: 470, high: 694 },
  { id: 3, feed: "spectrum_900", band: "cell900", title: "Pulse Loom", label: "900 · DOWNLINK", low: 935, high: 960 },
] as const;

export type Instrument = typeof instruments[number];
