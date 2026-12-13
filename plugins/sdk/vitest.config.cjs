const path = require("node:path");

module.exports = {
  root: __dirname,
  test: {
    environment: "node",
    include: [
      "pack-model-slot.test.ts",
      "pack-host-mesh.test.ts",
      "host-mesh-frame.test.ts",
      "talker-slots.test.ts",
      "rtl-sdr-airspace-motion.test.ts",
      "rtl-sdr-airspace-geo.test.ts",
      "rtl-sdr-airspace-astro.test.ts",
      "rtl-sdr-airspace-weather-meta.test.ts",
      "rtl-sdr-airspace-livery.test.ts",
      "rtl-sdr-airspace-location.test.ts",
      "rtl-sdr-airspace-airports.test.ts",
      "rtl-sdr-airspace-exhaust.test.ts",
      "rtl-sdr-airspace-scale.test.ts",
      "rtl-sdr-airspace-sky-look.test.ts",
    ],
  },
  esbuild: {
    target: "es2022",
  },
};
