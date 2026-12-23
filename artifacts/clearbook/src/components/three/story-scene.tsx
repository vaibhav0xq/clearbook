import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useFrame, useThree } from "@react-three/fiber";
import { Html, useCursor } from "@react-three/drei";
import * as THREE from "three";
import type { MotionValue } from "framer-motion";
import { format } from "date-fns";
import { formatUSD, formatQuantityBound, formatUSDBound } from "@/lib/format";
import { reliefRank, type StrataColumn } from "./strata-data";
import {
  COLOR_AMBER,
  COLOR_EDGE,
  Dust,
  Ground,
  LayerTooltipCard,
  LotBlock,
  LotFace,
  SceneCanvas,
  SceneEffects,
  SceneLights,
  WIDTH,
  createLotRegistry,
  faceVisibility,
  useLayout,
  useSceneSettings,
  type LayerPlacement,
} from "./strata-scene";
import { PROFILES, sceneTime, type FrameDirector, type Quality } from "./quality";
import {
  CHAPTER_COUNT,
  chapterAt,
  colorize,
  copyVisibility,
  dividendWave,
  WIDE_STORY_QUERY,
  local,
  reliefStory,
  scan,
  seg,
  split,
  storyWindow,
} from "./story-data";
import { DimensionLine, FloorType, Horizon, Torch, writeDimensionLine } from "./story-set";

export interface StorySceneProps {
  columns: StrataColumn[];
  /** Scroll progress through the pinned story, 0 to 1. Read every frame, never re-rendered. */
  progress: MotionValue<number>;
  /** Column walked through the relief chapter. */
  featuredMint: string | null;
  /** Column that receives the multiplier increase in the income chapter. */
  incomeMint: string | null;
  onHoverColumn?: (mint: string | null) => void;
  onSelectColumn?: (mint: string) => void;
  /** Quality tier forced by the device, or null to classify the GPU once the context is open. */
  hint?: Quality | null;
  reduced?: boolean;
  /** False while the canvas is off screen, which stops the render loop entirely. */
  visible?: boolean;
}

/** Gap between lots once the block has split. Wider than the app scene so the split reads. */
const STORY_GAP = 0.2;
/** Visual growth of the income column. The real multiplier change is printed in the copy. */
const INCOME_GROWTH = 0.07;
const COLOR_MONO = new THREE.Color("#72747c");
const COLOR_MONO_DIM = new THREE.Color("#585b63");
/** Where the columns sit on wide screens per chapter: 1 right of the copy, -1 left of it, 0 centred. Mirrors home.tsx. */
export const CHAPTER_SIDE = [1, -1, 1, -1, 0, 0, 0] as const;

interface LayerState {
  progress: number;
  lift: number;
  glow: number;
  dim: number;
  born: number | null;
}

interface Keyframe {
  position: THREE.Vector3;
  target: THREE.Vector3;
}

/** Whether the landing copy sits beside the scene, from the same media query the CSS uses. */
function useWideStory(): boolean {
  const [wide, setWide] = useState(() => window.matchMedia(WIDE_STORY_QUERY).matches);
  useEffect(() => {
    const query = window.matchMedia(WIDE_STORY_QUERY);
    const update = () => setWide(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return wide;
}

function StoryRig({
  progress,
  totalWidth,
  tallest,
  focusX,
  focusHeights,
  reduced,
  wide,
}: {
  progress: MotionValue<number>;
  totalWidth: number;
  tallest: number;
  focusX: { relief: number; income: number };
  focusHeights: { relief: number; income: number };
  reduced: boolean;
  wide: boolean;
}) {
  const { camera, size, scene } = useThree();
  const lookAt = useMemo(() => new THREE.Vector3(), []);
  const desired = useMemo(() => new THREE.Vector3(), []);
  const frames = useMemo<Keyframe[]>(
    () => Array.from({ length: CHAPTER_COUNT }, () => ({ position: new THREE.Vector3(), target: new THREE.Vector3() })),
    [],
  );
  const { director, continuous } = useSceneSettings();

  useFrame((state, delta) => {
    const persp = camera as THREE.PerspectiveCamera;
    const fov = wide ? 30 : 44;
    // On stacked layouts the copy sits under the scene, so the camera composes into the band between
    // the header and the copy, and the projection is offset so that band lands at the top of the
    // viewport. Everything below the band is the same frustum continued: floor, not a second view.
    const win = storyWindow(size.height, wide);
    const aspect = size.width / win.height;
    if (persp.fov !== fov || persp.aspect !== aspect || (persp.view?.enabled ?? false) !== !wide) {
      persp.fov = fov;
      persp.aspect = aspect;
      if (wide) persp.clearViewOffset();
      else persp.setViewOffset(size.width, win.height, 0, -win.top, size.width, size.height);
      persp.updateProjectionMatrix();
    }
    const halfFov = THREE.MathUtils.degToRad(fov / 2);
    const tanH = Math.tan(halfFov);
    const p = progress.get();
    const i = chapterAt(p);
    const l = local(p, i);
    const blend = seg(l, 0.6, 1);
    // Copy and scene swap sides between chapters on wide screens, centred where the copy sits low.
    const sideNow = THREE.MathUtils.lerp(CHAPTER_SIDE[i], CHAPTER_SIDE[Math.min(CHAPTER_COUNT - 1, i + 1)], blend);
    const share = wide ? 0.46 : 1;
    const fitZ = Math.max(8, (totalWidth / 2 + 0.7) / (tanH * aspect * share), (tallest * 0.6 + 1.3) / tanH);
    const visW = 2 * fitZ * tanH * aspect;
    const shiftFor = (side: number) => (wide ? -visW * 0.24 * side : 0);
    const shift = shiftFor(sideNow);
    // Close ups frame one column at roughly two thirds of the band height.
    const closeZFor = (h: number) => Math.max(6.5, (h * 0.8 + 1.3) / tanH);
    const closeOffFor = (z: number, side: number) => (wide ? 2 * z * tanH * aspect * 0.2 * side : 0);

    const [f0, f1, f2, f3, f4, f5, f6] = frames;
    // Balance: low and frontal, the row reads as a skyline.
    f0.position.set(shift + fitZ * 0.22, tallest * 0.42 + 1.1, fitZ * 0.96);
    f0.target.set(shift, tallest * 0.36, 0);

    // Lots: a raking three quarter view that tracks along the row as the chapter scrolls. The move
    // starts on the row's centre and runs towards its near end, so the far end never drifts under
    // the copy on wide screens.
    const track = seg(l, 0.05, 0.95) * totalWidth * 0.3;
    f1.position.set(shift + fitZ * 0.55 + track * 0.6, tallest * 0.9 + 0.6, fitZ * 0.72);
    f1.target.set(shift + track, tallest * 0.36, 0);

    const hr = focusHeights.relief;
    const zr = closeZFor(hr);
    const offR = closeOffFor(zr, CHAPTER_SIDE[2]);
    f2.position.set(focusX.relief - offR + zr * 0.46, hr * 0.5 + 0.9, zr * 0.88);
    f2.target.set(focusX.relief - offR, hr * 0.42, 0);

    // Income: a high three quarter view from further back, so the band is seen travelling up the
    // column while its neighbours stay low in the frame instead of towering into the copy.
    const hi = focusHeights.income;
    const zi = Math.max(closeZFor(hi), fitZ * 0.66);
    const offI = closeOffFor(zi, CHAPTER_SIDE[3]);
    f3.position.set(focusX.income - offI - zi * 0.3, hi + zi * 0.62, zi * 0.74);
    f3.target.set(focusX.income - offI, hi * 0.4, 0);

    // Marks: high and centred so every column and its colour is in frame above the strip.
    f4.position.set(0, tallest * 1.4 + 0.5, fitZ * 1.02);
    f4.target.set(0, tallest * 0.24, 0);

    // Proof: low and slightly off axis, the beam crosses the frame. The row stands beside the copy.
    const proofX = shiftFor(0.9);
    f5.position.set(proofX - 1.4, tallest * 0.3 + 0.4, fitZ * 0.96);
    f5.target.set(proofX, tallest * 0.42, 0);

    // Open: a slow turntable around the whole ledger, only while frames are drawn continuously.
    const turn = reduced || !continuous ? 0.35 : 0.35 + Math.sin(sceneTime() * 0.11) * 0.5;
    f6.position.set(Math.sin(turn) * fitZ * 1.1, tallest * 0.8 + 2, Math.cos(turn) * fitZ * 1.1);
    f6.target.set(0, tallest * 0.3, 0);

    const a = frames[i];
    const b = frames[Math.min(CHAPTER_COUNT - 1, i + 1)];
    desired.lerpVectors(a.position, b.position, blend);
    lookAt.lerpVectors(a.target, b.target, blend);

    const t = sceneTime();
    const orbitWeight = i === 0 ? 1 - blend : 0;
    // The slow orbit only runs while frames are drawn continuously. On demand it would keep the
    // scene awake for nothing.
    const orbit = reduced || !continuous ? 0 : Math.sin(t * 0.12) * 0.8 * orbitWeight;
    const parallax = reduced ? 0 : 0.8;
    desired.x += orbit + state.pointer.x * 0.9 * parallax;
    desired.y += state.pointer.y * 0.45 * parallax;

    const k = reduced ? 12 : 5.5;
    camera.position.x = THREE.MathUtils.damp(camera.position.x, desired.x, k, delta);
    camera.position.y = THREE.MathUtils.damp(camera.position.y, desired.y, k, delta);
    camera.position.z = THREE.MathUtils.damp(camera.position.z, desired.z, k, delta);
    camera.lookAt(lookAt);
    if (camera.position.distanceToSquared(desired) > 1e-6) director.wake(120);

    // Fog follows the camera distance so close ups keep depth without hiding the far columns.
    const fog = scene.fog as THREE.Fog | null;
    if (fog) {
      const dist = camera.position.distanceTo(lookAt);
      fog.near = dist * 1.25;
      fog.far = dist * 3.4;
    }
  });
  return null;
}

/** A soft falloff texture so the beam has no visible plane edges. */
function useBeamTexture() {
  return useMemo(() => {
    const size = 128;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      const img = ctx.createImageData(size, size);
      for (let y = 0; y < size; y++) {
        const v = y / (size - 1);
        const vertical = Math.min(1, v * 6) * Math.min(1, (1 - v) * 3);
        for (let x = 0; x < size; x++) {
          const u = (x / (size - 1) - 0.5) / 0.22;
          const a = Math.exp(-u * u) * vertical;
          // alphaMap reads the green channel, so the falloff goes into every channel.
          const i = (y * size + x) * 4;
          const v8 = Math.round(a * 255);
          img.data[i] = v8;
          img.data[i + 1] = v8;
          img.data[i + 2] = v8;
          img.data[i + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
    }
    const tex = new THREE.CanvasTexture(canvas);
    tex.needsUpdate = true;
    return tex;
  }, []);
}

/** Disposes a manually created texture when its owner unmounts. */
function useDispose(tex: THREE.Texture) {
  useEffect(() => () => tex.dispose(), [tex]);
}

/**
 * The scan line that sweeps the ledger in the pricing chapter. Its light stays in the scene at zero
 * intensity while it is off: a light that appears later changes the light count and forces every
 * shader in the scene to compile again, which is a visible freeze on any GPU.
 */
function Beam({ progress, minX, maxX, height }: { progress: MotionValue<number>; minX: number; maxX: number; height: number }) {
  const group = useRef<THREE.Group>(null);
  const falloff = useBeamTexture();
  useDispose(falloff);
  const coreMesh = useRef<THREE.Mesh>(null);
  const haloMesh = useRef<THREE.Mesh>(null);
  const core = useRef<THREE.MeshBasicMaterial>(null);
  const halo = useRef<THREE.MeshBasicMaterial>(null);
  const light = useRef<THREE.PointLight>(null);
  useFrame(() => {
    const s = scan(progress.get());
    const on = s > 0 && s < 1 ? Math.sin(s * Math.PI) ** 0.35 : 0;
    if (!group.current) return;
    const shown = on > 0.001;
    if (coreMesh.current) coreMesh.current.visible = shown;
    if (haloMesh.current) haloMesh.current.visible = shown;
    group.current.position.x = THREE.MathUtils.lerp(minX - 1.6, maxX + 1.6, s);
    if (core.current) core.current.opacity = 1 * on;
    if (halo.current) halo.current.opacity = 0.45 * on;
    if (light.current) light.current.intensity = 34 * on;
  });
  return (
    <group ref={group} position={[0, height / 2 + 0.4, 0.15]}>
      <mesh ref={coreMesh} visible={false}>
        <planeGeometry args={[0.16, height + 2.2]} />
        <meshBasicMaterial ref={core} color="#ffd18a" alphaMap={falloff} transparent opacity={0} blending={THREE.AdditiveBlending} depthWrite={false} toneMapped={false} />
      </mesh>
      <mesh ref={haloMesh} visible={false}>
        <planeGeometry args={[1.6, height + 2.2]} />
        <meshBasicMaterial ref={halo} color="#ffa733" alphaMap={falloff} transparent opacity={0} blending={THREE.AdditiveBlending} depthWrite={false} toneMapped={false} />
      </mesh>
      <pointLight ref={light} color="#ffb454" distance={7} intensity={0} position={[0, 0, 0.8]} />
    </group>
  );
}

function StoryLayers({
  columns,
  progress,
  featuredMint,
  incomeMint,
  onHoverColumn,
  onSelectColumn,
  reduced = false,
}: Omit<StorySceneProps, "hint" | "visible">) {
  const { placements, totalWidth, tallest } = useLayout(columns);
  const { quality, director } = useSceneSettings();
  const physical = PROFILES[quality].physical;
  const registry = useMemo(createLotRegistry, []);
  const states = useRef(new Map<string, LayerState>());
  const labelGroups = useRef(new Map<string, THREE.Group>());
  const tagGroups = useRef(new Map<string, THREE.Group>());
  const tooltipGroup = useRef<THREE.Group>(null);
  const stackHeights = useRef(new Map<string, number>());
  const [hovered, setHovered] = useState<LayerPlacement | null>(null);
  const [chapter, setChapter] = useState(0);
  const [reliefMethod, setReliefMethod] = useState<"fifo" | "lifo" | "hifo">("fifo");
  const reliefCache = useRef<{ p: number; column: StrataColumn | null; story: ReturnType<typeof reliefStory> }>({ p: -1, column: null, story: null });
  const dimension = useRef<THREE.Group>(null);
  const dimensionBounds = useRef<number[]>([]);
  useCursor(!!hovered);
  const onHover = useCallback((p: LayerPlacement, over: boolean) => setHovered((h) => (over ? p : h?.layer.id === p.layer.id ? null : h)), []);

  // Anything that changes what the scene shows asks for frames until the motion has settled.
  useEffect(() => director.wake(2500), [director, columns, featuredMint, incomeMint, hovered, chapter, reliefMethod]);

  const featured = useMemo(() => columns.find((c) => c.mint === featuredMint) ?? null, [columns, featuredMint]);
  const incomeColumn = useMemo(() => columns.find((c) => c.mint === incomeMint) ?? null, [columns, incomeMint]);

  const columnX = useMemo(() => {
    const m = new Map<string, number>();
    for (const p of placements) if (!m.has(p.column.mint)) m.set(p.column.mint, p.x);
    return m;
  }, [placements]);

  const fullHeights = useMemo(() => {
    const m = new Map<string, number>();
    for (const c of columns) {
      const hs = placements.filter((p) => p.column.mint === c.mint).map((p) => p.h);
      m.set(c.mint, hs.reduce((s, h) => s + h, 0) + Math.max(0, hs.length - 1) * STORY_GAP);
    }
    return m;
  }, [columns, placements]);

  const ranks = useMemo(() => {
    const m = new Map<string, number>();
    for (const c of columns) reliefRank(c, reliefMethod).forEach((r, id) => m.set(id, r));
    return m;
  }, [columns, reliefMethod]);

  useEffect(() => {
    onHoverColumn?.(hovered ? hovered.column.mint : null);
  }, [hovered, onHoverColumn]);

  const xs = placements.map((p) => p.x);
  const minX = xs.length ? Math.min(...xs) : 0;
  const maxX = xs.length ? Math.max(...xs) : 0;

  useFrame((state, delta) => {
    const t = sceneTime();
    const p = progress.get();
    const ch = chapterAt(p);
    if (ch !== chapter) setChapter(ch);
    const sp = split(p);
    const col = colorize(p);
    const wave = dividendWave(p);
    const sc = scan(p);
    // The relief walk sorts lots, so it is only recomputed when scroll or data changed.
    const cache = reliefCache.current;
    if (cache.p !== p || cache.column !== featured) {
      cache.p = p;
      cache.column = featured;
      cache.story = reliefStory(p, featured ?? undefined);
    }
    const relief = cache.story;
    if (relief && relief.method !== reliefMethod) setReliefMethod(relief.method);
    const focusMint = ch === 2 ? featuredMint : ch === 3 ? incomeMint : null;
    const activeMint = hovered?.column.mint ?? focusMint;
    const beamX = THREE.MathUtils.lerp(minX - 1.6, maxX + 1.6, sc);
    const beamOn = sc > 0 && sc < 1;
    // Every eased value keeps the scene awake until it has settled.
    let moving = false;

    const acc = stackHeights.current;
    acc.clear();
    const bounds = dimensionBounds.current;
    bounds.length = 0;
    let dimX = 0;
    for (const pl of placements) {
      const mesh = registry.meshes.get(pl.layer.id);
      const mat = registry.materials.get(pl.layer.id);
      if (!mesh || !mat) continue;
      let st = states.current.get(pl.layer.id);
      if (!st) {
        st = { progress: 0, lift: 0, glow: 0, dim: 1, born: null };
        states.current.set(pl.layer.id, st);
      }
      // A lot hidden by the shader gate has not appeared yet, so its entrance waits for it.
      if (!mesh.visible) st.born = null;
      else if (st.born === null) st.born = t + pl.columnIndex * 0.05 + pl.layerIndex * 0.07;
      const age = st.born === null ? 0 : Math.max(0, t - st.born);
      // Snaps to exactly one at the end so a settled lot stops asking for frames.
      const target = reduced || age >= 0.9 ? 1 : age <= 0 ? 0 : 1 - Math.pow(2, (-10 * age) / 0.9);
      st.progress = Math.max(st.progress, target);

      const isIncome = pl.column.mint === incomeMint;
      const grow = isIncome ? 1 + INCOME_GROWTH * wave : 1;
      const fraction = relief?.fractions.get(pl.layer.id) ?? 0;
      const isHovered = hovered?.layer.id === pl.layer.id;
      const inActive = activeMint === null || activeMint === pl.column.mint;
      const finale = ch === CHAPTER_COUNT - 1 && !hovered ? 0.7 : 1;
      // The income close up keeps its neighbours darker because the copy sits over them.
      const idle = ch === 3 ? 0.26 : 0.42;
      st.dim = THREE.MathUtils.damp(st.dim, (inActive ? 1 : idle) * finale, 5, delta);

      const y0 = acc.get(pl.column.mint) ?? 0;
      const h = pl.h * st.progress * grow;
      const centerY = y0 + h / 2;
      acc.set(pl.column.mint, y0 + h + STORY_GAP * sp * st.progress);

      // Amber band rising through the income column as the multiplier is applied.
      const colH = (fullHeights.get(pl.column.mint) ?? 1) * (1 + INCOME_GROWTH);
      const bandY = wave * (colH + 0.8) - 0.4;
      const band = isIncome && wave > 0 && wave < 1 ? Math.exp(-Math.pow((centerY - bandY) / 0.5, 2)) : 0;
      const flash = beamOn ? Math.exp(-Math.pow((pl.x - beamX) / 0.55, 2)) : 0;

      const targetLift = fraction > 0 ? 1.05 * fraction : isHovered ? 0.18 : 0;
      const targetGlow = Math.max(fraction > 0 ? 0.5 + 0.2 * fraction : 0, isHovered ? 0.85 : 0, band * 0.9, flash * 0.55);
      st.lift = THREE.MathUtils.damp(st.lift, targetLift, 6, delta);
      st.glow = THREE.MathUtils.damp(st.glow, targetGlow, 9, delta);
      if (
        st.progress < 1 ||
        Math.abs(st.dim - (inActive ? 1 : idle) * finale) > 2e-3 ||
        Math.abs(st.lift - targetLift) > 1e-3 ||
        Math.abs(st.glow - targetGlow) > 2e-3
      )
        moving = true;

      mesh.position.set(pl.x, centerY, st.lift);
      mesh.scale.set(1, Math.max(0.0001, st.progress * grow), 1);

      // One unbroken block before the split, then beds of alternating tone, then colour by result.
      const mono = pl.layerIndex % 2 === 0 ? COLOR_MONO : COLOR_MONO_DIM;
      mat.color.copy(COLOR_MONO).lerp(mono, sp).lerp(pl.color, col).multiplyScalar(st.dim);
      mat.emissive.copy(mat.color).lerp(COLOR_AMBER, st.glow);
      // Flat emissive fill is lowest before the split so the block reads by its lighting alone.
      mat.emissiveIntensity = (0.14 + 0.06 * sp + st.glow * 1.1) * st.dim;
      // Unknown basis lots turn translucent once the ledger is marked, so the gap in the books is visible.
      mat.opacity = pl.layer.basisUnknown ? THREE.MathUtils.lerp(0.96, 0.42, col) : 1;

      const edge = registry.edges.get(pl.layer.id);
      if (edge) {
        edge.color.copy(COLOR_EDGE).lerp(COLOR_AMBER, st.glow);
        edge.opacity = (0.06 + 0.1 * sp + st.glow * 0.7) * st.dim;
      }
      const faceGroup = registry.faceGroups.get(pl.layer.id);
      const face = registry.faceTexts.get(pl.layer.id);
      if (faceGroup && face) {
        faceGroup.position.set(pl.x, centerY, WIDTH / 2 + 0.004 + st.lift);
        const dist = state.camera.position.distanceTo(mesh.position);
        face.fillOpacity = faceVisibility(dist, 10, 15) * sp * st.progress * (isHovered || fraction > 0 ? 1 : 0.8) * (0.2 + 0.8 * st.dim);
      }

      const tag = tagGroups.current.get(pl.layer.id);
      if (tag) tag.position.set(pl.x - WIDTH / 2 - 0.58, centerY, 0.3);
      if (isHovered && tooltipGroup.current) tooltipGroup.current.position.set(pl.x, centerY, st.lift);

      // The featured column is measured: one boundary per lot edge, following the split and the lift.
      if (pl.column.mint === featuredMint) {
        dimX = pl.x;
        if (bounds.length === 0) bounds.push(y0);
        bounds.push(y0 + h);
      }
    }

    const dim = dimension.current?.children[0] as THREE.LineSegments | undefined;
    if (dim) {
      const show = Math.max(copyVisibility(p, 1), copyVisibility(p, 2)) * sp;
      writeDimensionLine(dim, dimX, 0.3, bounds, show);
    }

    for (const c of columns) {
      const g = labelGroups.current.get(c.mint);
      if (g) g.position.set(columnX.get(c.mint) ?? 0, (acc.get(c.mint) ?? 0) + 0.42, 0);
    }
    if (moving) director.wake(150);
  });

  const focusMint = chapter === 2 ? featuredMint : chapter === 3 ? incomeMint : null;
  const showValues = chapter >= 4;
  const wide = useWideStory();
  // Lot tags sit left of the column, which only fits beside the copy on wide screens.
  const showTags = (chapter === 1 || chapter === 2) && wide;
  const focusHeights = {
    relief: featured ? (fullHeights.get(featured.mint) ?? tallest) : tallest,
    income: incomeColumn ? (fullHeights.get(incomeColumn.mint) ?? tallest) : tallest,
  };
  const focusX = {
    relief: featured ? (columnX.get(featured.mint) ?? 0) : 0,
    income: incomeColumn ? (columnX.get(incomeColumn.mint) ?? 0) : 0,
  };

  return (
    <group>
      <StoryRig progress={progress} totalWidth={totalWidth} tallest={tallest} focusX={focusX} focusHeights={focusHeights} reduced={reduced} wide={wide} />
      <FloorType progress={progress} />
      <Horizon progress={progress} />
      <Torch enabled={!reduced} />
      <group ref={dimension}>
        <DimensionLine />
      </group>
      {placements.map((pl) => (
        <LotBlock key={pl.layer.id} placement={pl} registry={registry} physical={physical} onHover={onHover} onSelect={onSelectColumn} />
      ))}
      {placements.map((pl) => (
        <LotFace key={`face-${pl.layer.id}`} placement={pl} registry={registry} />
      ))}

      <Beam progress={progress} minX={minX} maxX={maxX} height={tallest} />

      {columns.map((c) => {
        const dimmed = (focusMint !== null && focusMint !== c.mint) || chapter === CHAPTER_COUNT - 1;
        const active = (hovered?.column.mint ?? focusMint) === c.mint;
        return (
          <group
            key={c.mint}
            ref={(g: THREE.Group | null) => {
              if (g) labelGroups.current.set(c.mint, g);
              else labelGroups.current.delete(c.mint);
            }}
          >
            <Html center zIndexRange={[20, 0]} style={{ pointerEvents: "none" }}>
              <div
                className={`flex flex-col items-center gap-1 whitespace-nowrap transition-all duration-700 ${
                  dimmed ? "opacity-15" : active ? "opacity-100 scale-105" : "opacity-75"
                }`}
                style={{ transitionTimingFunction: "cubic-bezier(0.16,1,0.3,1)" }}
              >
                <span className="num text-[12px] tracking-[0.16em] text-foreground">{c.symbol}</span>
                <span className="num text-[11px] text-muted-foreground">
                  {showValues ? formatUSDBound(c.value) : `${formatQuantityBound(c.quantity, 4)} sh`}
                </span>
              </div>
            </Html>
          </group>
        );
      })}

      {showTags &&
        featured &&
        featured.layers.map((layer) => (
          <group
            key={layer.id}
            ref={(g: THREE.Group | null) => {
              if (g) tagGroups.current.set(layer.id, g);
              else tagGroups.current.delete(layer.id);
            }}
          >
            <Html zIndexRange={[20, 0]} style={{ pointerEvents: "none", transform: "translate(-100%, -50%)" }}>
              <div className="flex items-center gap-2.5 whitespace-nowrap text-[11px] animate-in fade-in slide-in-from-right-2 duration-500">
                <span className="text-foreground/90">{layer.openedAt ? format(new Date(layer.openedAt), "MMM d, yyyy") : "Opening balance"}</span>
                {chapter === 1 ? (
                  <span className="num text-muted-foreground">{formatQuantityBound(layer.quantity, 2)} sh</span>
                ) : (
                  <>
                    <span className="num text-muted-foreground">{layer.basisUnknown ? "Unknown cost" : `${formatUSD(layer.costPerShare)} / sh`}</span>
                    <span className="num text-primary">#{(ranks.get(layer.id) ?? 0) + 1}</span>
                  </>
                )}
              </div>
            </Html>
          </group>
        ))}

      {hovered && (
        <group ref={tooltipGroup}>
          <Html position={[0, 0, 0.9]} zIndexRange={[40, 0]} style={{ pointerEvents: "none", transform: "translate(18px, -50%)" }}>
            <LayerTooltipCard layer={hovered.layer} method={reliefMethod} rank={ranks.get(hovered.layer.id) ?? 0} />
          </Html>
        </group>
      )}
    </group>
  );
}

export default function StoryScene({ hint = null, reduced = false, visible = true, ...props }: StorySceneProps) {
  const { progress } = props;
  // Scrolling drives the story, so every change of the progress value asks for frames.
  const wake = useCallback((director: FrameDirector) => progress.on("change", () => director.wake(600)), [progress]);
  return (
    <SceneCanvas hint={hint} visible={visible} wake={wake} camera={{ position: [0, 3.4, 12], fov: 30, near: 0.1, far: 120 }}>
      <SceneLights />
      <group position={[0, -0.02, 0]}>
        <StoryLayers {...props} reduced={reduced} />
        <Ground />
        {!reduced && <Dust />}
      </group>
      <SceneEffects />
    </SceneCanvas>
  );
}
