// Stage backdrop behind host Three.js airspace scenery (dim sky wash; meshes carry the picture).
void main() {
  vec3 dir = normalize(vDir);
  float g = 0.42 + 0.38 * dir.y;
  vec3 col = mix(uBg, uAccent, g);
  col *= (1.0 + uAudio * 0.08);
  fragColor = vec4(col * uBright, uOpacity);
}