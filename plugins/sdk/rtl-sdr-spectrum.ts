/** Slot zero metadata shared by the sandbox pack and the host scenery. */
export const RS_META_INSTRUMENT = 30;
export const RS_META_SWEEP = 29;
export const RS_SPECTRUM_BINS = 63;

export const instruments = [
  { id: 1, feed: "spectrum_dab", band: "dab", title: "Prism Choir", label: "DAB · BAND III", low: 174, high: 230 },
  { id: 2, feed: "spectrum_tv", band: "tv", title: "Afterglow Range", label: "UHF · TV", low: 470, high: 694 },
  { id: 3, feed: "spectrum_900", band: "cell900", title: "Pulse Loom", label: "900 · DOWNLINK", low: 935, high: 960 },
] as const;

export type Instrument = typeof instruments[number];
