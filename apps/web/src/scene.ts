import {
  CircleGeometry, Color, CylinderGeometry, DirectionalLight, Group, HemisphereLight, Mesh, MeshBasicMaterial,
  MeshStandardMaterial, OrthographicCamera, RingGeometry, Scene, WebGLRenderer,
} from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

const palette = ['#eb7b49', '#e9b47c', '#ffe3b6', '#de612f', '#d18b5b', '#ffb478', '#e27443', '#f5d6a9', '#b84932', '#f6a773'];
const travel = [1.45, 0.85, 1.7, 0.65, 1.37, 0.8, 1.65, 0.95, 1.33, 1.06];
const cycle = 13;
const smooth = (value: number) => { const bounded = Math.min(1, Math.max(0, value)); return bounded * bounded * (3 - 2 * bounded); };

export function mountScene(container: HTMLElement, toggle: HTMLButtonElement) {
  const preference = matchMedia('(prefers-reduced-motion: reduce)');
  if (preference.matches) return;
  const renderer = new WebGLRenderer({ alpha: true, antialias: true, powerPreference: 'low-power' });
  renderer.setClearColor(0x000000, 0);
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1.6));

  const scene = new Scene();
  const camera = new OrthographicCamera();
  camera.position.set(7.8, 8.5, 11);
  camera.lookAt(0, 0.2, 0);
  camera.near = 0.1;
  camera.far = 60;
  scene.add(new HemisphereLight('#fff0d7', '#463027', 2.45));
  const key = new DirectionalLight('#ffe5b8', 3.18);
  key.position.set(-5, 10, 4);
  scene.add(key);
  const rim = new DirectionalLight('#f6a16d', 1.2);
  rim.position.set(5, 2, -5);
  scene.add(rim);

  const platformGeometry = new CylinderGeometry(2.5, 2.58, 0.12, 80);
  const platformMaterial = new MeshStandardMaterial({ color: '#513631', roughness: 0.93 });
  const platform = new Mesh(platformGeometry, platformMaterial);
  platform.position.y = -0.07;
  scene.add(platform);

  const layout = new Group();
  layout.position.y = 0.004;
  layout.rotation.x = -Math.PI / 2;
  scene.add(layout);
  const lines = new MeshBasicMaterial({ color: '#795146', transparent: true, opacity: 0.75 });
  const rings = [new RingGeometry(1.01, 1.022, 80), new RingGeometry(2.37, 2.385, 100), new RingGeometry(4.52, 4.535, 100)];
  rings.forEach((geometry) => layout.add(new Mesh(geometry, lines)));
  const markGeometry = new CircleGeometry(0.025, 9);
  const marks = new MeshBasicMaterial({ color: '#d09b78', transparent: true, opacity: 0.55 });
  for (let index = 0; index < 42; index++) {
    const angle = index * Math.PI * 2 / 42;
    const dot = new Mesh(markGeometry, marks);
    dot.position.set(3.62 * Math.sin(angle), 3.62 * Math.cos(angle), 0);
    layout.add(dot);
  }

  const seatGeometry = new RoundedBoxGeometry(0.72, 0.16, 0.69, 3, 0.075);
  const backGeometry = new RoundedBoxGeometry(0.69, 0.47, 0.13, 3, 0.062);
  const legGeometry = new RoundedBoxGeometry(0.055, 0.47, 0.055, 2, 0.02);
  const railGeometry = new RoundedBoxGeometry(0.055, 0.49, 0.055, 2, 0.02);
  const shadowGeometry = new CircleGeometry(0.54, 24);
  const hardware = new MeshStandardMaterial({ color: '#59332b', metalness: 0.26, roughness: 0.42 });
  const materials = palette.map((color) => new MeshStandardMaterial({ color: new Color(color), roughness: 0.55 }));
  const shadowMaterial = new MeshBasicMaterial({ color: '#271b18', transparent: true, opacity: 0.55, depthWrite: false });

  const chairs = materials.map((material) => {
    const chair = new Group();
    const seat = new Mesh(seatGeometry, material);
    seat.position.y = 0.49;
    const back = new Mesh(backGeometry, material);
    back.position.set(0, 0.97, -0.29);
    back.rotation.x = 0.12;
    chair.add(seat, back);
    for (const side of [-1, 1]) {
      for (const front of [-1, 1]) {
        const leg = new Mesh(legGeometry, hardware);
        leg.position.set(side * 0.273, 0.246, front * 0.245);
        leg.rotation.z = side * 0.08;
        leg.rotation.x = -front * 0.08;
        chair.add(leg);
      }
      const rail = new Mesh(railGeometry, hardware);
      rail.position.set(side * 0.23, 0.67, -0.293);
      chair.add(rail);
    }
    const shadow = new Mesh(shadowGeometry, shadowMaterial);
    shadow.rotation.x = -Math.PI / 2;
    shadow.position.y = 0.011;
    shadow.scale.set(1.15, 0.72, 1);
    chair.add(shadow);
    scene.add(chair);
    return chair;
  });

  let elapsed = 1.55;
  let previous = 0;
  let frame = 0;
  let inView = true;
  let paused = false;

  function draw() {
    const phase = elapsed % cycle;
    chairs.forEach((chair, index) => {
      const joined = preference.matches ? 1 : smooth((phase - index * 0.17) / 3.75) * (1 - smooth((phase - 9.8 - index * 0.065) / 2.35));
      const angle = index * Math.PI * 2 / chairs.length + (1 - joined) * Math.sin(index * 9.3) * 0.24;
      const radius = 2.59 + (1 - joined) * travel[index];
      chair.position.set(Math.sin(angle) * radius, 0, Math.cos(angle) * radius);
      chair.rotation.y = angle + Math.PI + (1 - joined) * Math.sin(index * 3.6 + 1) * 0.55;
    });
    renderer.render(scene, camera);
  }

  function tick(time: number) {
    if (!previous || time - previous >= 1000 / 31) {
      elapsed += previous ? Math.min((time - previous) / 1000, 0.08) : 0;
      previous = time;
      draw();
    }
    frame = requestAnimationFrame(tick);
  }

  function playback() {
    const running = !paused && !preference.matches && inView && !document.hidden;
    if (running && !frame) { previous = 0; frame = requestAnimationFrame(tick); }
    else if (!running && frame) { cancelAnimationFrame(frame); frame = 0; }
    toggle.hidden = preference.matches;
    toggle.textContent = paused ? 'Play motion' : 'Pause motion';
    toggle.setAttribute('aria-pressed', String(paused));
  }

  function resize() {
    const { clientWidth: width, clientHeight: height } = container;
    if (width === 0 || height === 0) return;
    const aspect = width / height;
    const vertical = Math.max(8.4, 10.2 / aspect);
    camera.left = -vertical * aspect / 2;
    camera.right = vertical * aspect / 2;
    camera.top = vertical / 2;
    camera.bottom = -vertical / 2;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);
    draw();
  }

  function onToggle() { paused = !paused; playback(); }
  function onPreference() { draw(); playback(); }
  const size = new ResizeObserver(resize);
  const visibility = new IntersectionObserver(([visible]) => { inView = visible.isIntersecting; playback(); });

  function dispose() {
    cancelAnimationFrame(frame);
    size.disconnect();
    visibility.disconnect();
    toggle.removeEventListener('click', onToggle);
    preference.removeEventListener('change', onPreference);
    document.removeEventListener('visibilitychange', playback);
    for (const geometry of [platformGeometry, markGeometry, seatGeometry, backGeometry, legGeometry, railGeometry, shadowGeometry, ...rings]) geometry.dispose();
    for (const material of [platformMaterial, lines, marks, hardware, shadowMaterial, ...materials]) material.dispose();
    renderer.dispose();
    renderer.domElement.remove();
    container.classList.remove('scene-ready');
    toggle.hidden = true;
  }

  resize();
  container.append(renderer.domElement);
  container.classList.add('scene-ready');
  size.observe(container);
  visibility.observe(container);
  toggle.addEventListener('click', onToggle);
  preference.addEventListener('change', onPreference);
  document.addEventListener('visibilitychange', playback);
  renderer.domElement.addEventListener('webglcontextlost', dispose, { once: true });
  addEventListener('pagehide', (event) => { if (!event.persisted) dispose(); }, { once: true });
  playback();
}
