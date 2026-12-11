import {
  CatmullRomCurve3, CircleGeometry, Color, CylinderGeometry, DirectionalLight, Group, HemisphereLight,
  InstancedMesh, MathUtils, Mesh, MeshBasicMaterial, MeshStandardMaterial, Object3D, OrthographicCamera,
  RingGeometry, Scene, TubeGeometry, Vector3, WebGLRenderer,
} from 'three';
import type { BufferGeometry, Material } from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

const seats = [
  { angle: -2.3, reserveAt: 2.4 },
  { angle: -.85, reserveAt: 3.45 },
  { angle: 2.38, reserveAt: 4.5 },
  { angle: .77, reserveAt: 6.12 },
];
const minimum = 3;
const reservationSpan = .64;
const minimumAt = seats[minimum - 1].reserveAt + reservationSpan;
const confirmAt = 8.15;
const duration = 10.7;
const phases = ['listed', 'reserved', 'ready', 'confirmed'];

function ease(elapsed: number, start: number, span: number) {
  const progress = MathUtils.clamp((elapsed - start) / span, 0, 1);
  return progress * progress * (3 - 2 * progress);
}

function mesh<Geometry extends BufferGeometry, Surface extends Material>(
  geometry: Geometry, surface: Surface, horizontal = 0, elevation = 0, depth = 0,
) {
  const item = new Mesh(geometry, surface);
  item.position.set(horizontal, elevation, depth);
  return item;
}

function buildBooking(world: Scene, bearing: number) {
  const resources = new Set<BufferGeometry | Material>();
  function keep<Resource extends BufferGeometry | Material>(resource: Resource) {
    resources.add(resource);
    return resource;
  }
  const box = (width: number, height: number, depth: number, radius: number) =>
    keep(new RoundedBoxGeometry(width, height, depth, 2, radius));
  const cylinder = (top: number, base: number, height: number, segments = 48) =>
    keep(new CylinderGeometry(top, base, height, segments));
  const matte = (color: string, roughness = .64) => keep(new MeshStandardMaterial({ color, roughness }));
  const flat = (color: string) => keep(new MeshBasicMaterial({ color }));
  const guide = flat('#d7c2aa');
  const shadow = keep(new MeshBasicMaterial({ color: '#895f46', opacity: .12, transparent: true, depthWrite: false }));
  const shadowGeometry = keep(new CircleGeometry(1, 32));
  const settledColor = new Color('#177c6e');
  const reservedColor = new Color('#d65d39');
  const emptyColor = new Color('#e9ae65');
  const offColor = new Color('#4c9580');
  const amber = new Color('#fac272');
  const confirmedMark = new Color('#b1ead2');

  function floorShadow(horizontal: number, depth: number) {
    const item = mesh(shadowGeometry, shadow, .07, .009, .08);
    item.rotation.x = -Math.PI / 2;
    item.scale.set(horizontal, depth, 1);
    return item;
  }

  const ring = mesh(keep(new RingGeometry(2.26, 2.273, 80)), guide, 0, .002);
  ring.rotation.x = -Math.PI / 2;
  world.add(ring);
  const dots = new InstancedMesh(keep(new CircleGeometry(.023, 8)), guide, 64);
  const pose = new Object3D();
  pose.rotation.x = -Math.PI / 2;
  for (let index = 0; index < dots.count; index++) {
    const angle = index / dots.count * Math.PI * 2;
    pose.position.set(3.61 * Math.sin(angle), .004, 3.61 * Math.cos(angle));
    pose.updateMatrix();
    dots.setMatrixAt(index, pose.matrix);
  }
  world.add(dots);
  const wavePaint = keep(new MeshBasicMaterial({ color: '#c57c3e', transparent: true, opacity: 0, depthWrite: false }));
  const wave = mesh(keep(new RingGeometry(1.34, 1.37, 64)), wavePaint, 0, .022);
  wave.rotation.x = -Math.PI / 2;
  world.add(wave);

  const facing = new Vector3(Math.sin(bearing), 0, Math.cos(bearing));
  const lateral = new Vector3(facing.z, 0, -facing.x);
  const table = new Group();
  const oak = matte('#c6925f');
  table.add(floorShadow(1.24, 1.13), mesh(cylinder(.49, .58, .11), oak, 0, .055),
    mesh(cylinder(.33, .39, .49), oak, 0, .31), mesh(cylinder(1.25, 1.23, .17), matte('#edc489'), 0, .63));
  const ticket = new Group();
  ticket.position.copy(facing).multiplyScalar(-.37);
  ticket.rotation.y = bearing;
  ticket.add(mesh(box(1.65, 1.11, .145, .073), matte('#23776b'), 0, .555));
  const ticketInk = flat('#fff1d2');
  ticket.add(mesh(box(.29, .21, .033, .036), flat('#f5bb76'), -.52, .795, .077),
    mesh(box(.83, .05, .018, .018), ticketInk, .16, .85, .08),
    mesh(box(.61, .04, .018, .018), ticketInk, .05, .71, .08));
  const notch = box(.35, .153, .027, .044);
  const slots = Array.from({ length: minimum }, (_, index) => {
    const slot = mesh(notch, flat('#4c9580'), (index - 1) * .44, .295, .08);
    ticket.add(slot);
    return slot;
  });
  table.add(ticket);
  world.add(table);

  const cushion = box(.88, .19, .82, .082);
  const back = box(.88, .51, .15, .066);
  const leg = box(.085, .49, .085, .028);
  const rail = box(.083, .55, .083, .028);
  const frameWood = matte('#936149');
  const edge = cylinder(.26, .26, .081, 36);
  const face = cylinder(.218, .218, .014, 36);
  const rim = matte('#3f9c83', .46);
  const mint = matte('#b8e3cc', .48);
  const coinInk = flat('#175b50');
  const dollar = keep(new TubeGeometry(new CatmullRomCurve3([
    new Vector3(.099, .054, -.083), new Vector3(-.022, .054, -.111), new Vector3(-.082, .054, -.061),
    new Vector3(-.023, .054, -.013), new Vector3(.082, .054, .035), new Vector3(.058, .054, .092), new Vector3(-.09, .054, .108),
  ]), 24, .013, 6, false));
  const dollarStem = box(.021, .02, .274, .007);
  const guests = seats.map(({ angle, reserveAt }, index) => {
    const chair = new Group();
    const surface = matte('#e9ae65');
    const backrest = mesh(back, surface, 0, .976, -.345);
    backrest.rotation.x = .14;
    chair.add(floorShadow(.56, .46), mesh(cushion, surface, 0, .526), backrest);
    for (const side of [-1, 1]) {
      for (const end of [-1, 1]) {
        const support = mesh(leg, frameWood, side * .337, .246, end * .315);
        support.rotation.z = side * .078;
        support.rotation.x = -end * .06;
        chair.add(support);
      }
      chair.add(mesh(rail, frameWood, side * .325, .704, -.34));
    }
    const direction = new Vector3(Math.sin(angle + bearing), 0, Math.cos(angle + bearing));
    chair.rotation.y = angle + bearing + Math.PI;
    const coin = new Group();
    coin.rotation.y = bearing;
    coin.add(mesh(edge, rim), mesh(face, mint, 0, .044), mesh(dollar, coinInk), mesh(dollarStem, coinInk, 0, .055));
    const wallet = direction.clone().multiplyScalar(3.60);
    const payout = facing.clone().multiplyScalar(.71 + .08 * (index % 2)).addScaledVector(lateral, (index - 1) * .51);
    world.add(chair, coin);
    return { chair, surface, coin, direction, wallet, payout, reserveAt };
  });

  return {
    update(elapsed: number) {
      const confirms = ease(elapsed, confirmAt + .35, .94);
      const pulse = MathUtils.clamp((elapsed - minimumAt) / .82, 0, 1);
      wave.scale.setScalar(1 + pulse * .62);
      wavePaint.opacity = .55 * Math.sin(Math.PI * pulse) * (1 - pulse);
      ticket.position.y = .715 + .12 * (1 - ease(elapsed, 0, .92));
      slots.forEach((slot, index) => {
        slot.material.color.copy(offColor).lerp(amber, ease(elapsed, seats[index].reserveAt, reservationSpan)).lerp(confirmedMark, confirms);
      });
      guests.forEach(({ chair, surface, coin, direction, wallet, payout, reserveAt }, index) => {
        const reserved = ease(elapsed, reserveAt, reservationSpan);
        const selected = index < minimum;
        const transferred = selected ? ease(elapsed, confirmAt + .35 + index * .16, 1.23) : 0;
        const radius = 2.74 - .40 * reserved + (selected ? -.09 : .44) * confirms;
        chair.position.copy(direction).multiplyScalar(radius);
        surface.color.copy(emptyColor).lerp(reservedColor, reserved).lerp(settledColor, selected ? confirms : 0);
        coin.position.lerpVectors(wallet, payout, transferred);
        coin.position.y = MathUtils.lerp(.059, .762, transferred) + .18 * Math.sin(Math.PI * reserved) + .88 * Math.sin(Math.PI * transferred);
        coin.rotation.z = .38 * Math.sin(Math.PI * transferred);
      });
    },
    dispose() {
      dots.dispose();
      resources.forEach((resource) => resource.dispose());
    },
  };
}

export function mountScene(container: HTMLElement, toggle: HTMLButtonElement) {
  const preference = matchMedia('(prefers-reduced-motion: reduce)');
  const figure = container.closest('.hero-art');
  if (preference.matches || !figure) return;
  const captions = figure.querySelectorAll<HTMLElement>('[data-booking-step]');
  const track = figure.querySelectorAll('.art-track span');
  const renderer = new WebGLRenderer({ alpha: true, antialias: true, powerPreference: 'low-power' });
  renderer.setClearAlpha(0);
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1.6));
  const world = new Scene();
  const camera = new OrthographicCamera();
  camera.position.set(7.8, 8.8, 11.6);
  camera.lookAt(0, .36, 0);
  camera.near = .1;
  camera.far = 60;
  world.add(new HemisphereLight('#fff6e6', '#c4a492', 1.65));
  const key = new DirectionalLight('#fff4dd', 2.25);
  key.position.set(-4, 8, 5);
  const rim = new DirectionalLight('#ddfcf6', .84);
  rim.position.set(5, 3, -5);
  world.add(key, rim);
  const booking = buildBooking(world, Math.atan2(camera.position.x, camera.position.z));

  let elapsed = 0;
  let phase = -1;
  let previous = 0;
  let frame = 0;
  let inView = false;
  let paused = false;
  let disposed = false;

  function describe(index: number) {
    if (index === phase) return;
    phase = index;
    captions.forEach((caption) => caption.classList.toggle('is-current', caption.dataset.bookingStep === (phases[index] ?? 'static')));
    track.forEach((segment, position) => {
      segment.classList.toggle('is-complete', position < index);
      segment.classList.toggle('is-current', position === index);
    });
  }

  function draw() {
    booking.update(elapsed);
    describe(elapsed >= confirmAt ? 3 : elapsed >= minimumAt ? 2 : elapsed >= seats[0].reserveAt ? 1 : 0);
    renderer.render(world, camera);
  }

  function tick(time: number) {
    if (!previous || time - previous >= 1000 / 31) {
      elapsed = Math.min(duration, elapsed + (previous ? Math.min((time - previous) / 1000, .1) : 0));
      previous = time;
      draw();
    }
    if (elapsed < duration) frame = requestAnimationFrame(tick);
    else { frame = 0; playback(); }
  }

  function playback() {
    if (disposed) return;
    const running = elapsed < duration && !paused && !preference.matches && inView && !document.hidden;
    if (running && !frame) { previous = 0; frame = requestAnimationFrame(tick); }
    else if (!running && frame) { cancelAnimationFrame(frame); frame = 0; }
    toggle.hidden = preference.matches;
    toggle.textContent = elapsed >= duration ? 'Replay motion' : paused ? 'Play motion' : 'Pause motion';
  }

  function resize() {
    if (disposed) return;
    const { clientWidth: width, clientHeight: height } = container;
    if (width === 0 || height === 0) return;
    const aspect = width / height;
    const vertical = Math.max(4.7, 8.15 / aspect);
    camera.left = -vertical * aspect / 2;
    camera.right = vertical * aspect / 2;
    camera.top = vertical / 2;
    camera.bottom = -vertical / 2;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);
    if (!preference.matches) draw();
  }

  function onToggle() {
    if (elapsed >= duration) { elapsed = 0; paused = false; draw(); }
    else paused = !paused;
    playback();
  }

  function onPreference() {
    container.classList.toggle('scene-ready', !preference.matches);
    if (preference.matches) describe(-1);
    else draw();
    playback();
  }

  function onPageHide(event: PageTransitionEvent) { if (!event.persisted) dispose(); }
  const size = new ResizeObserver(resize);
  const visibility = new IntersectionObserver(([entry]) => {
    inView = entry.intersectionRatio >= .15;
    playback();
  }, { threshold: .15 });

  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelAnimationFrame(frame);
    size.disconnect();
    visibility.disconnect();
    toggle.removeEventListener('click', onToggle);
    preference.removeEventListener('change', onPreference);
    document.removeEventListener('visibilitychange', playback);
    removeEventListener('pagehide', onPageHide);
    renderer.domElement.removeEventListener('webglcontextlost', dispose);
    booking.dispose();
    renderer.dispose();
    if (!renderer.getContext().isContextLost()) renderer.forceContextLoss();
    renderer.domElement.remove();
    container.classList.remove('scene-ready');
    describe(-1);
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
  addEventListener('pagehide', onPageHide);
  playback();
  return dispose;
}
