// ============================================================================
// GRAPHICS: CORRECT COLOR, AND LIGHT THAT COMES FROM THE SKY OF EACH HOUR
// ============================================================================
// Two things made the world look like a plastic model. Colors were lit without
// converting them (sRGB values used as if they were light), which flattens
// every shade; and a fixed studio environment lit everything equally, so noon
// and midnight looked the same and shadows vanished.
//  1. Shaders decode colors and textures to linear light, and the renderer
//     encodes the result back for the screen (one place, no material changes).
//  2. The ambient light and the reflections are captured from the actual sky,
//     again and again as the hours go by. Underground keeps a studio light.
const Graphics = (() => {
  const CHUNKS = THREE.ShaderChunk;
  const DECODE = `
#ifndef MV_DECODE
#define MV_DECODE
vec3 mvDecode( vec3 c ) { return mix( pow( max( c, vec3( 0.0 ) ), vec3( 2.2 ) ), c, step( vec3( 1.0 ), c ) ); }
#endif
`;

  function replace(name, from, to) {
    if (!CHUNKS[name].includes(from)) { console.warn(`[GRAPHICS] ${name} not patched`); return; }
    CHUNKS[name] = CHUNKS[name].replace(from, to);
  }

  // Must run before the first material compiles (this file loads before main.js)
  function patchShaders() {
    CHUNKS.common = `${CHUNKS.common}\n${DECODE}`;
    ['meshbasic_frag', 'meshlambert_frag', 'meshphong_frag', 'meshphysical_frag', 'sprite_frag', 'points_frag', 'linedashed_frag'].forEach((name) => {
      replace(name, 'vec4 diffuseColor = vec4( diffuse, opacity );', 'vec4 diffuseColor = vec4( mvDecode( diffuse ), opacity );');
      if (CHUNKS[name].includes('vec3 totalEmissiveRadiance = emissive;')) replace(name, 'vec3 totalEmissiveRadiance = emissive;', 'vec3 totalEmissiveRadiance = mvDecode( emissive );');
      // The library copy is what built-in materials compile from
      const library = { meshbasic_frag: 'basic', meshlambert_frag: 'lambert', meshphong_frag: 'phong', meshphysical_frag: 'standard', sprite_frag: 'sprite', points_frag: 'points', linedashed_frag: 'dashed' }[name];
      THREE.ShaderLib[library].fragmentShader = CHUNKS[name];
      if (library === 'standard') THREE.ShaderLib.physical.fragmentShader = CHUNKS[name];
    });
    // Some textures were flagged as sRGB and others not: decode each exactly once
    replace('map_fragment', 'texelColor = mapTexelToLinear( texelColor );', 'texelColor.rgb = mvDecode( texelColor.rgb );');
    replace('emissivemap_fragment', 'emissiveMapTexelToLinear( emissiveColor ).rgb', 'mvDecode( emissiveColor.rgb )');
    replace('color_fragment', 'diffuseColor.rgb *= vColor;', 'diffuseColor.rgb *= mvDecode( vColor );');
    // Signs, posters, screens and labels keep the exact colors of their picture
    ['basic', 'sprite', 'points', 'dashed'].forEach((name) => {
      THREE.ShaderLib[name].fragmentShader = THREE.ShaderLib[name].fragmentShader.replace('#include <tonemapping_fragment>', '');
    });
  }
  patchShaders();

  // --------------------------------------------------------------------------
  // Light: sky color at each hour, captured as the ambient light of the world
  // --------------------------------------------------------------------------
  let renderer = null;
  let scene = null;
  let pmrem = null;
  let studio = null; // indoor light for the underground
  let skyTarget = null;
  let skyScene = null;
  let skyMaterial = null;
  let captured = null;

  function init(options) {
    renderer = options.renderer;
    scene = options.scene;
    renderer.outputEncoding = THREE.sRGBEncoding;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.82;
    pmrem = new THREE.PMREMGenerator(renderer);
    // Indoor light: the studio room with its lamps turned down (they were set
    // for the old, uncorrected colors and burned out every floor)
    const room = new THREE.RoomEnvironment();
    room.traverse((node) => { if (node.isMesh && node.material.isMeshBasicMaterial) node.material.color.multiplyScalar(0.42); if (node.isLight) node.intensity *= 0.5; });
    studio = pmrem.fromScene(room, 0.04).texture;
    scene.environment = studio;
    // The same gradient as the visible sky, in linear light, plus a ground
    // that bounces a little of the light back (nothing is black from below)
    skyMaterial = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: { top: { value: new THREE.Color() }, bottom: { value: new THREE.Color() }, ground: { value: new THREE.Color() }, power: { value: 1 }, sunDirection: { value: new THREE.Vector3(0, 1, 0) }, sunColor: { value: new THREE.Color() } },
      vertexShader: 'varying vec3 vDir; void main() { vDir = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: `uniform vec3 top; uniform vec3 bottom; uniform vec3 ground; uniform float power; uniform vec3 sunDirection; uniform vec3 sunColor; varying vec3 vDir;
        void main() {
          vec3 d = normalize(vDir);
          vec3 color = mix(bottom, top, pow(max(d.y, 0.0), 0.55));
          color += sunColor * pow(max(dot(d, sunDirection), 0.0), 24.0);
          color = mix(color, ground, smoothstep(0.02, -0.12, d.y));
          gl_FragColor = vec4(color * power, 1.0);
          #include <encodings_fragment>
        }`
    });
    skyScene = new THREE.Scene();
    skyScene.add(new THREE.Mesh(new THREE.SphereGeometry(50, 32, 16), skyMaterial));
  }

  const linear = (target, color) => target.copy(color).convertGammaToLinear(2.2);

  // Called every frame with the light of the moment (see City.updateEnvironment).
  // A new capture is taken only when the sky changed enough to notice.
  function update({ top, bottom, light, night, sunDirection, sunColor, indoors }) {
    if (!pmrem) return;
    waterTime.value = performance.now() / 1000;
    if (indoors) { if (scene.environment !== studio) scene.environment = studio; return; }
    const direction = sunDirection.clone().normalize();
    const now = [top.r, top.g, top.b, bottom.r, bottom.g, bottom.b, light, night, direction.x * 0.3, direction.y * 0.3];
    const changed = !captured || now.some((value, i) => Math.abs(value - captured[i]) > 0.02);
    if (changed) {
      captured = now;
      const u = skyMaterial.uniforms;
      linear(u.top.value, top);
      linear(u.bottom.value, bottom);
      // Moonlight reads as cold gray, not as neon blue
      [u.top.value, u.bottom.value].forEach((color) => { const gray = (color.r + color.g + color.b) / 3; color.lerp(new THREE.Color(gray * 0.9, gray, gray * 1.18), night * 0.72); });
      u.ground.value.copy(u.bottom.value).lerp(u.top.value, 0.3).multiply(new THREE.Color(0.34, 0.33, 0.27));
      u.sunDirection.value.copy(direction);
      linear(u.sunColor.value, sunColor).multiplyScalar(light * 1.6);
      // Eyes adapt: moonlight is brightened so the night stays readable
      u.power.value = 0.8 + night * 7.5;
      const next = pmrem.fromScene(skyScene, 0, 0.1, 100);
      if (skyTarget) skyTarget.dispose();
      skyTarget = next;
    }
    if (scene.environment !== skyTarget.texture) scene.environment = skyTarget.texture;
  }

  // --------------------------------------------------------------------------
  // Water: small moving waves that bend the reflection of the sky and break the
  // sun into glints. Waves are computed per pixel in world space, so any flat
  // surface can use it (no texture, no visible repetition).
  // --------------------------------------------------------------------------
  const waterTime = { value: 0 };
  function waterShader(shader) {
    shader.uniforms.waterTime = waterTime;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vWaterPos;')
      .replace('#include <project_vertex>', '#include <project_vertex>\nvWaterPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
varying vec3 vWaterPos;
uniform float waterTime;
vec2 waveSlope( vec2 p, vec2 direction, float size, float speed, float height ) {
  float k = 6.2831853 / size;
  return direction * height * k * cos( dot( p, direction ) * k + waterTime * speed );
}`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
  vec2 wp = vWaterPos.xz;
  wp += vec2( sin( wp.y * 0.21 + waterTime * 0.3 ), cos( wp.x * 0.17 - waterTime * 0.24 ) ) * 1.3;
  vec2 slope = waveSlope( wp, vec2( 0.80, 0.60 ), 9.0, 1.1, 0.085 ) + waveSlope( wp, vec2( -0.55, 0.83 ), 5.3, 1.5, 0.045 );
  float waterDistance = length( vViewPosition );
  slope += ( waveSlope( wp, vec2( 0.28, -0.96 ), 2.3, 2.3, 0.016 ) + waveSlope( wp, vec2( -0.97, -0.23 ), 1.37, 3.1, 0.009 ) ) * exp( - waterDistance * 0.025 );
  slope *= 1.0 / ( 1.0 + waterDistance * 0.006 );
  normal = normalize( ( viewMatrix * vec4( normalize( vec3( - slope.x, 1.0, - slope.y ) ), 0.0 ) ).xyz );`);
  }
  function water(color = '#0f4a5e', options = {}) {
    const surface = new THREE.MeshStandardMaterial({ color, roughness: 0.1, metalness: 0.02, transparent: true, opacity: 0.985, ...options });
    surface.userData.grainKind = 'water'; // keeps the surface-grain patch away
    surface.onBeforeCompile = waterShader;
    return surface;
  }

  return { init, update, water };
})();
