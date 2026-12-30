import React, { useEffect, useRef, useState } from "react";
import { ArrowRight, RotateCw } from "lucide-react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { CSS2DRenderer, CSS2DObject } from "three/examples/jsm/renderers/CSS2DRenderer.js";
import { statusColor, timeKyiv } from "../App.jsx";
import { heatColor, pickHandoffs, HANDOFF_COLORS, scoreAgents } from "../heatmap.js";
import SceneSwitch from "./SceneSwitch.jsx";
import { agentSubtitle, getCanvasTheme, useTheme } from "../theme.js";

const PRESETS = {
  iso: { pos: [6, 17, 30], target: [0, 0, 0] },
  top: { pos: [0, 34, 0.01], target: [0, 0, 0] },
  front: { pos: [0, 3, 30], target: [0, 0, 0] },
};

function beginFly(w, selected, runs) {
  if (!w || !selected) return;
  let key = selected.kind + ":" + selected.id;
  if (selected.kind === "run") {
    const run = (runs || []).find((r) => r.id === selected.id);
    if (run) key = "agent:" + run.agentId;
  }
  const pos = w.positions?.get(key);
  if (!pos) return;
  w.fly = {
    fromC: w.camera.position.clone(),
    toC: pos.clone().add(new THREE.Vector3(3.2, 2.4, 4.6)),
    fromT: w.controls.target.clone(),
    toT: pos.clone(),
    t0: performance.now(),
    dur: 750,
  };
}

function floorTexture(stops) {
  const c = document.createElement("canvas"); c.width = c.height = 512;
  const g = c.getContext("2d");
  const grd = g.createRadialGradient(256, 256, 0, 256, 256, 256);
  grd.addColorStop(0, stops[0]);
  grd.addColorStop(0.35, stops[1]);
  grd.addColorStop(1, stops[2]);
  g.fillStyle = grd; g.fillRect(0, 0, 512, 512);
  return new THREE.CanvasTexture(c);
}

function applySceneTheme(w, themeId) {
  if (!w) return;
  const ct = getCanvasTheme(themeId);
  w.scene.fog = new THREE.FogExp2(new THREE.Color(ct.fog).getHex(), ct.fogDensity);
  if (w.floor) {
    w.floor.material.map?.dispose?.();
    w.floor.material.map = floorTexture(ct.floor);
    w.floor.material.needsUpdate = true;
  }
  if (w.stars) {
    w.stars.material.color.set(ct.stars);
    w.stars.material.opacity = ct.starOpacity;
  }
  w.keyLight?.color.set(ct.keyLight);
  w.fillLight?.color.set(ct.fillLight);
  w.theme = themeId;
}

function glowTexture() {
  const c = document.createElement("canvas");
  c.width = c.height = 128;
  const g = c.getContext("2d");
  const grd = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  grd.addColorStop(0, "rgba(255,255,255,1)");
  grd.addColorStop(0.25, "rgba(255,255,255,0.45)");
  grd.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = grd;
  g.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(c);
}

function SwarmCanvas({ state, setSelected, sceneMode, setSceneMode, showLabels, setShowLabels, selected, heatmap, setHeatmap, allow3d = true }) {
  const mountRef = useRef(null);
  const world = useRef(null);
  const stateRef = useRef(state);
  const [autoRotate, setAutoRotate] = useState(() => typeof window === "undefined" || !window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  const [hover, setHover] = useState(null);
  const autoRef = useRef(autoRotate);
  const labelsRef = useRef(showLabels);
  const theme = useTheme();
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const ct = getCanvasTheme(theme);

  useEffect(() => {
    const w = world.current;
    if (!w) return;
    applySceneTheme(w, theme);
    w.signature = "";
  }, [theme]);
  stateRef.current = state;
  autoRef.current = autoRotate;
  labelsRef.current = showLabels;

  // init scene once
  useEffect(() => {
    const mount = mountRef.current;
    const scene = new THREE.Scene();
    scene.fog = new THREE.FogExp2(0x101319, 0.018);
    const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 500);
    camera.position.set(...PRESETS.iso.pos);
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    mount.appendChild(renderer.domElement);
    const labels = new CSS2DRenderer();
    labels.domElement.style.position = "absolute";
    labels.domElement.style.inset = "0";
    labels.domElement.style.pointerEvents = "none";
    labels.domElement.style.zIndex = "1";
    labels.domElement.style.visibility = labelsRef.current ? "visible" : "hidden";
    renderer.domElement.style.cursor = "grab";
    mount.appendChild(labels.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.06;
    controls.autoRotateSpeed = 0.6;
    controls.maxDistance = 80;
    controls.minDistance = 4;

    scene.add(new THREE.AmbientLight(0xffffff, 0.55));
    const key = new THREE.PointLight(0xff5500, 120, 120);
    key.position.set(0, 10, 0);
    scene.add(key);
    const fill = new THREE.DirectionalLight(0x88aaff, 0.6);
    fill.position.set(-10, 20, 10);
    scene.add(fill);

    // Subtle faded floor disc instead of a grid: gives depth without busy lines.
    const floorTex = floorTexture(getCanvasTheme().floor);
    const floor = new THREE.Mesh(new THREE.CircleGeometry(34, 96), new THREE.MeshBasicMaterial({ map: floorTex, transparent: true, depthWrite: false }));
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -6;
    scene.add(floor);

    // starfield
    const starGeo = new THREE.BufferGeometry();
    const starPos = new Float32Array(900 * 3);
    for (let i = 0; i < 900; i++) { starPos[i * 3] = (Math.random() - 0.5) * 220; starPos[i * 3 + 1] = (Math.random() - 0.5) * 140; starPos[i * 3 + 2] = (Math.random() - 0.5) * 220; }
    starGeo.setAttribute("position", new THREE.BufferAttribute(starPos, 3));
    const stars = new THREE.Points(starGeo, new THREE.PointsMaterial({ color: 0x667088, size: 0.35, transparent: true, opacity: 0.7 }));
    scene.add(stars);

    const graph = new THREE.Group();
    scene.add(graph);

    const resize = () => {
      const w = mount.clientWidth, h = mount.clientHeight;
      renderer.setSize(w, h); labels.setSize(w, h);
      camera.aspect = w / h; camera.updateProjectionMatrix();
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(mount);

    const ray = new THREE.Raycaster();
    const mouse = new THREE.Vector2();
    let downAt = null;
    const pick = (ev) => {
      const rect = renderer.domElement.getBoundingClientRect();
      mouse.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
      mouse.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
      ray.setFromCamera(mouse, camera);
      const hits = ray.intersectObjects(graph.children.filter((o) => o.userData.pick), true);
      for (const h of hits) { let o = h.object; while (o && !o.userData.pick) o = o.parent; if (o) return o.userData.pick; }
      return null;
    };
    const onDown = (e) => { downAt = [e.clientX, e.clientY]; renderer.domElement.style.cursor = "grabbing"; };
    const onUp = (e) => {
      if (!downAt) return;
      const moved = Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]);
      downAt = null;
      const p = pick(e);
      renderer.domElement.style.cursor = p ? "pointer" : "grab";
      if (moved > 5) return;
      if (p?.kind === "handoff") {
        if (p.issueId) world.current?.onSelect({ kind: "issue", id: p.issueId });
        return;
      }
      if (p && p.kind !== "project") world.current?.onSelect(p);
    };
    const onMove = (e) => {
      if (downAt) return;
      const p = pick(e);
      renderer.domElement.style.cursor = p ? "pointer" : "grab";
      setHover(p);
    };
    const onLeave = () => { renderer.domElement.style.cursor = "grab"; setHover(null); };
    renderer.domElement.addEventListener("pointerdown", onDown);
    renderer.domElement.addEventListener("pointerup", onUp);
    renderer.domElement.addEventListener("pointermove", onMove);
    renderer.domElement.addEventListener("pointerleave", onLeave);

    const clock = new THREE.Clock();
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let raf;
    const animate = () => {
      raf = requestAnimationFrame(animate);
      const t = clock.getElapsedTime();
      const fly = world.current?.fly;
      if (fly) {
        const u = Math.min(1, (performance.now() - fly.t0) / fly.dur);
        const e = 1 - Math.pow(1 - u, 3);
        camera.position.lerpVectors(fly.fromC, fly.toC, e);
        controls.target.lerpVectors(fly.fromT, fly.toT, e);
        if (u >= 1) world.current.fly = null;
      }
      controls.autoRotate = autoRef.current && !world.current?.fly;
      controls.update();
      for (const o of graph.children) {
        const u = o.userData;
        if (u.ring) {
          const s = reduceMotion ? 1 : u.pulse ? 1 + 0.18 * Math.sin(t * 4 + u.phase) : 1 + 0.04 * Math.sin(t * 1.5 + u.phase);
          u.ring.scale.setScalar(s);
          u.ring.material.opacity = !reduceMotion && u.pulse ? 0.55 + 0.35 * Math.sin(t * 4 + u.phase) : 0.5;
        }
        if (u.halo && !reduceMotion) u.halo.material.rotation = t * 0.3;
        if (u.bob) o.position.y = u.baseY + (reduceMotion ? 0 : Math.sin(t * 0.8 + u.phase) * 0.25);
        if (u.core && !reduceMotion) { u.core.rotation.y = t * 0.25; u.core.rotation.x = t * 0.1; }
      }
      if (!reduceMotion) {
        for (const p of world.current?.particles || []) {
          p.t = (p.t + p.speed) % 1;
          const pt = p.curve.getPoint(p.t);
          p.sprite.position.copy(pt);
        }
      }
      renderer.render(scene, camera);
      labels.render(scene, camera);
    };
    animate();

    world.current = { scene, camera, controls, graph, glow: glowTexture(), particles: [], signature: "", positions: new Map(), fly: null, labelRenderer: labels, onSelect: (p) => setSelected(p), floor, stars, keyLight: key, fillLight: fill };
    applySceneTheme(world.current, themeRef.current);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      renderer.domElement.removeEventListener("pointerdown", onDown);
      renderer.domElement.removeEventListener("pointerup", onUp);
      renderer.domElement.removeEventListener("pointermove", onMove);
      renderer.domElement.removeEventListener("pointerleave", onLeave);
      controls.dispose();
      renderer.dispose();
      mount.removeChild(renderer.domElement);
      mount.removeChild(labels.domElement);
      world.current = null;
    };
  }, []);

  useEffect(() => { if (world.current) world.current.controls.autoRotate = autoRotate && !world.current.fly; }, [autoRotate]);

  useEffect(() => {
    const el = world.current?.labelRenderer?.domElement;
    if (el) el.style.visibility = showLabels ? "visible" : "hidden";
  }, [showLabels]);

  useEffect(() => { beginFly(world.current, selected, stateRef.current?.runs); }, [selected]);

  // Rebuild the graph only when its layout changes; update visual state in place.
  useEffect(() => {
    const w = world.current;
    if (!w || !state) return;
    const ct = getCanvasTheme(theme);
    const glowBlend = ct.glow === "additive" ? THREE.AdditiveBlending : THREE.NormalBlending;
    const scored = heatmap && !state._heatDecorated ? scoreAgents(state) : null;
    const heatOf = (a) => (heatmap ? (a.heatT ?? scored?.get(a.id)?.heatT ?? 0) : 0);
    const flows = pickHandoffs(state);
    const runningIssues = new Set(state.runs.filter((r) => ["running", "queued"].includes(r.status)).map((r) => r.issueId));
    const sig = JSON.stringify({
      theme,
      heat: !!heatmap,
      p: state.projects.map((p) => [p.id, p.name]),
      a: state.agents.map((a) => [a.id, a.name, a.reportsTo, a.currentIssue?.projectId, a.projectIds]),
      i: state.issues.filter((i) => !["done", "cancelled"].includes(i.status)).map((i) => [i.id, i.assigneeAgentId, i.projectId, i.parentId]),
      r: state.relations.filter((r) => r.type === "blocks").map((r) => [r.issueId, r.relatedIssueId]),
      h: flows.map((h) => [h.id, h.fromAgentId, h.toAgentId, h.kind, h.issueId, h.issueIdentifier, h.title, h.at]),
    });
    const visualSig = JSON.stringify({
      a: state.agents.map((a) => [a.status, agentSubtitle(a), Math.round(heatOf(a) * 4)]),
      i: state.issues.filter((i) => !["done", "cancelled"].includes(i.status)).slice(0, 80).map((i) => [i.status, runningIssues.has(i.id), i.identifier]),
    });
    if (sig === w.signature) {
      if (visualSig !== w.visualSig) {
        w.visualSig = visualSig;
        for (const update of w.updaters || []) update({ state, heatOf, runningIssues });
      }
      return;
    }
    w.signature = sig;
    w.visualSig = visualSig;

    const g = w.graph;
    while (g.children.length) {
      const o = g.children.pop();
      o.traverse?.((c) => { c.geometry?.dispose?.(); if (c.element?.parentNode) c.element.parentNode.removeChild(c.element); });
    }
    w.particles = [];
    const updaters = [];
    w.updaters = updaters;
    const edgeUpdaters = [];

    const addLabel = (parent, html, cls, position, center) => {
      const el = document.createElement("div");
      el.className = "node-label " + (cls || "");
      el.innerHTML = html;
      const lab = new CSS2DObject(el);
      lab.position.set(position[0], position[1], position[2] || 0);
      if (center) lab.center.set(center[0], center[1]);
      parent.add(lab);
      return lab;
    };
    const esc = (s) => String(s || "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));

    // hubs
    const projects = state.projects.length ? state.projects : [{ id: "_company", name: state.company?.name || "Company" }];
    const hubPos = new Map();
    const hubR = projects.length > 1 ? 7 : 0;
    projects.forEach((p, idx) => {
      const ang = (idx / projects.length) * Math.PI * 2;
      const pos = new THREE.Vector3(Math.cos(ang) * hubR, 0, Math.sin(ang) * hubR);
      hubPos.set(p.id, pos);
      const hub = new THREE.Group();
      hub.position.copy(pos);
      const core = new THREE.Mesh(new THREE.IcosahedronGeometry(1.5, 1), new THREE.MeshStandardMaterial({ color: new THREE.Color(ct.hub), emissive: new THREE.Color(ct.hub), emissiveIntensity: 0.55, wireframe: true }));
      hub.add(core);
      const inner = new THREE.Mesh(new THREE.IcosahedronGeometry(0.9, 2), new THREE.MeshStandardMaterial({ color: new THREE.Color(ct.hub), emissive: new THREE.Color(ct.hub), emissiveIntensity: 0.9 }));
      hub.add(inner);
      const halo = new THREE.Sprite(new THREE.SpriteMaterial({ map: w.glow, color: new THREE.Color(ct.hub), transparent: true, opacity: 0.55 * ct.glowScale, blending: glowBlend, depthWrite: false }));
      halo.scale.setScalar(7);
      hub.add(halo);
      hub.userData.core = core;
      addLabel(hub, esc(p.name.toUpperCase()), "hub", [0, 2.35, 0], [0.5, 1]);
      g.add(hub);
    });

    const agentProject = (a) => {
      if (a.currentIssue?.projectId && hubPos.has(a.currentIssue.projectId)) return a.currentIssue.projectId;
      const pid = a.projectIds.find((x) => hubPos.has(x));
      if (pid) return pid;
      const mm = projects.find((p) => /multimodal/i.test(p.name));
      if (mm && /multimodal/i.test(a.name)) return mm.id;
      return projects[0].id;
    };

    const agentPos = new Map();
    const byHub = new Map();
    const agentReportEdges = new Map();
    const agentIndexes = new Map();
    state.agents.forEach((a, index) => { agentIndexes.set(a, index); const hp = agentProject(a); if (!byHub.has(hp)) byHub.set(hp, []); byHub.get(hp).push(a); });
    const edges = [];
    for (const [hp, list] of byHub) {
      const center = hubPos.get(hp);
      const R = 7.5 + Math.max(0, list.length - 6) * 0.6;
      list.forEach((a, idx) => {
        const agentIndex = agentIndexes.get(a);
        const ang = (idx / list.length) * Math.PI * 2 + (list.length === 4 ? Math.PI / 4 : 0.4);
        const pos = new THREE.Vector3(center.x + Math.cos(ang) * R, (idx % 2 ? 1.2 : -0.6), center.z + Math.sin(ang) * R);
        agentPos.set(a.id, pos);
        const heatT = heatOf(a);
        const col = new THREE.Color(heatmap ? heatColor(heatT) : statusColor(a.status));
        const node = new THREE.Group();
        node.position.copy(pos);
        node.userData = { pick: { kind: "agent", id: a.id, name: a.name }, bob: true, baseY: pos.y, phase: idx };
        const sphere = new THREE.Mesh(new THREE.SphereGeometry(0.75, 32, 32), new THREE.MeshStandardMaterial({ color: col, emissive: col, emissiveIntensity: heatmap ? 0.35 + heatT * 0.9 : (a.status === "running" ? 1.1 : 0.45), roughness: 0.35 }));
        node.add(sphere);
      if (ct.ink) {
        const outline = new THREE.Mesh(new THREE.SphereGeometry(0.84, 32, 32), new THREE.MeshBasicMaterial({ color: 0x1e1629, side: THREE.BackSide }));
        node.add(outline);
      }
        const ring = new THREE.Mesh(new THREE.TorusGeometry(1.15, 0.045, 12, 64), new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.6 }));
        ring.rotation.x = Math.PI / 2.3;
        node.add(ring);
        node.userData.ring = ring;
        node.userData.pulse = !heatmap && a.status === "running";
        if (heatmap) {
          const heatRing = new THREE.Mesh(new THREE.TorusGeometry(1.45 + heatT * 0.9, 0.03 + heatT * 0.045, 8, 48), new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.28 + heatT * 0.6 }));
          heatRing.rotation.x = Math.PI / 2;
          node.add(heatRing);
          node.userData.heatRing = heatRing;
        }
        const glow = new THREE.Sprite(new THREE.SpriteMaterial({ map: w.glow, color: col, transparent: true, opacity: (heatmap ? 0.28 + heatT * 0.6 : (a.status === "running" ? 0.7 : 0.3)) * ct.glowScale, blending: glowBlend, depthWrite: false }));
        glow.scale.setScalar(heatmap ? 2.4 + heatT * 2.8 : 3.2);
        node.add(glow);
        const ox = Math.cos(ang);
        const above = idx % 2 === 1;
        const centerX = ox > 0.35 ? 0 : ox < -0.35 ? 1 : 0.5;
        const ax = Math.abs(ox) > 0.35 ? ox * 1.55 : 0;
        const ay = above ? 1.7 : -1.55;
        const label = addLabel(
          node,
          "<span class=\"nm\">" + esc(a.name) + "</span><small>" + esc(agentSubtitle(a)) + "</small>",
          "",
          [ax, ay, 0],
          [centerX, above ? 1 : 0],
        );
        g.add(node);
        const hubEdge = { from: center, to: pos, active: a.status === "running", color: col };
        const reportEdge = { from: null, to: pos, active: a.status === "running", color: new THREE.Color(ct.report), report: true };
        edges.push(hubEdge);
        agentReportEdges.set(a.id, reportEdge);
        let lastHeat = Math.round(heatT * 4);
        let lastStatus = a.status;
        updaters.push((next) => {
          const agent = next.state.agents[agentIndex];
          const heat = next.heatOf(agent);
          const heatChanged = heatmap && Math.round(heat * 4) !== lastHeat;
          const subtitle = agentSubtitle(agent);
          const small = label.element.querySelector("small");
          if (small && small.textContent !== subtitle) small.textContent = subtitle;
          if (agent.status === lastStatus && !heatChanged) return;
          lastStatus = agent.status;
          if (heatChanged) lastHeat = Math.round(heat * 4);
          const currentHeat = heatmap ? heat : 0;
          const color = hubEdge.color;
          if (!heatmap || heatChanged) color.set(heatmap ? heatColor(currentHeat) : statusColor(agent.status));
          sphere.material.color.copy(color);
          sphere.material.emissive.copy(color);
          ring.material.color.copy(color);
          glow.material.color.copy(color);
          if (!heatmap) {
            sphere.material.emissiveIntensity = agent.status === "running" ? 1.1 : 0.45;
            node.userData.pulse = agent.status === "running";
            glow.material.opacity = (agent.status === "running" ? 0.7 : 0.3) * ct.glowScale;
          } else if (heatChanged) {
            sphere.material.emissiveIntensity = 0.35 + currentHeat * 0.9;
            glow.material.opacity = (0.28 + currentHeat * 0.6) * ct.glowScale;
            glow.scale.setScalar(2.4 + currentHeat * 2.8);
            const hr = node.userData.heatRing;
            hr.geometry.dispose();
            hr.geometry = new THREE.TorusGeometry(1.45 + currentHeat * 0.9, 0.03 + currentHeat * 0.045, 8, 48);
            hr.material.color.copy(color);
            hr.material.opacity = 0.28 + currentHeat * 0.6;
          }
          hubEdge.active = agent.status === "running";
          reportEdge.active = agent.status === "running";
        });
      });
    }

    // task nodes orbiting their assignee (or hub if unassigned)
    const openIssues = state.issues.filter((i) => !["done", "cancelled"].includes(i.status)).slice(0, 80);
    const issuePos = new Map();
    const perAgent = new Map();
    openIssues.forEach((i) => {
      const anchorId = i.assigneeAgentId && agentPos.has(i.assigneeAgentId) ? i.assigneeAgentId : null;
      const anchor = anchorId ? agentPos.get(anchorId) : hubPos.get(i.projectId) || hubPos.get(projects[0].id);
      const k = anchorId || "hub:" + (i.projectId || "");
      const n = perAgent.get(k) || 0; perAgent.set(k, n + 1);
      const ang = n * 1.1 + 0.3;
      const rr = anchorId ? 2.4 : 3.6;
      const pos = new THREE.Vector3(anchor.x + Math.cos(ang) * rr, anchor.y + 1.6 + (n % 3) * 0.5, anchor.z + Math.sin(ang) * rr);
      issuePos.set(i.id, pos);
      const col = new THREE.Color(statusColor(i.status));
      const node = new THREE.Group();
      node.position.copy(pos);
      node.userData = { pick: { kind: "issue", id: i.id }, bob: true, baseY: pos.y, phase: n };
      const running = runningIssues.has(i.id);
      const box = new THREE.Mesh(new THREE.OctahedronGeometry(0.32, 0), new THREE.MeshStandardMaterial({ color: col, emissive: col, emissiveIntensity: running ? 1 : 0.35 }));
      node.add(box);
      const outline = ct.ink ? new THREE.Mesh(new THREE.OctahedronGeometry(0.4, 0), new THREE.MeshBasicMaterial({ color: 0x1e1629, side: THREE.BackSide })) : null;
      if (outline) node.add(outline);
      let issueLabel = null;
      const setRunning = (on) => {
        box.scale.setScalar(on ? 0.42 / 0.32 : 1);
        outline?.scale.setScalar(on ? 0.5 / 0.4 : 1);
        box.material.emissiveIntensity = on ? 1 : 0.35;
        if (on && !issueLabel) issueLabel = addLabel(node, "<span class=\"nm\">" + esc(i.identifier) + "</span>", "mini", [0, -1.15, 0], [0.5, 0]);
        if (!on && issueLabel) {
          issueLabel.removeFromParent();
          issueLabel.element.remove();
          issueLabel = null;
        }
      };
      setRunning(running);
      g.add(node);
      const issueEdge = anchorId ? { from: anchor, to: pos, active: running, color: col, thin: true } : null;
      if (issueEdge) edges.push(issueEdge);
      let lastStatus = i.status;
      let lastRunning = running;
      updaters.push((next) => {
        const issue = next.state.issues.find((x) => x.id === i.id);
        const on = next.runningIssues.has(i.id);
        if (issue.status !== lastStatus) {
          col.set(statusColor(issue.status));
          box.material.color.copy(col);
          box.material.emissive.copy(col);
          lastStatus = issue.status;
        }
        if (on !== lastRunning) {
          setRunning(on);
          lastRunning = on;
        }
        if (issueLabel) {
          const identifier = String(issue.identifier || "");
          const name = issueLabel.element.querySelector(".nm");
          if (name && name.textContent !== identifier) name.textContent = identifier;
        }
        if (issueEdge) issueEdge.active = on;
      });
    });
    // parent → child links
    openIssues.forEach((i) => { if (i.parentId && issuePos.has(i.parentId) && issuePos.has(i.id)) edges.push({ from: issuePos.get(i.parentId), to: issuePos.get(i.id), active: false, color: new THREE.Color(ct.parent), thin: true }); });
    // dependency relations
    state.relations.filter((r) => r.type === "blocks").forEach((r) => { if (issuePos.has(r.issueId) && issuePos.has(r.relatedIssueId)) edges.push({ from: issuePos.get(r.issueId), to: issuePos.get(r.relatedIssueId), active: true, color: new THREE.Color(ct.blocks), thin: true }); });

    // reporting lines between agents
    state.agents.forEach((a) => { if (a.reportsTo && agentPos.has(a.reportsTo) && agentPos.has(a.id)) { const edge = agentReportEdges.get(a.id); edge.from = agentPos.get(a.reportsTo); edges.push(edge); } });

    w.positions = new Map();
    agentPos.forEach((v, id) => w.positions.set("agent:" + id, v.clone()));
    issuePos.forEach((v, id) => w.positions.set("issue:" + id, v.clone()));
    beginFly(w, selected, state.runs);

    edges.forEach((e, idx) => {
      const mid = e.from.clone().add(e.to).multiplyScalar(0.5);
      mid.y += e.thin ? 0.3 : 1.2;
      const curve = new THREE.QuadraticBezierCurve3(e.from, mid, e.to);
      const pts = curve.getPoints(32);
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      const line = new THREE.Line(geo, new THREE.LineBasicMaterial({ color: e.color, transparent: true, opacity: e.active ? 0.75 : e.thin ? 0.18 : 0.3 }));
      g.add(line);
      let particles = [];
      let active = e.active;
      const setActive = (on) => {
        line.material.opacity = on ? 0.75 : e.thin ? 0.18 : 0.3;
        if (on && !particles.length) {
          for (const second of [false, true]) {
            const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: w.glow, color: e.color, transparent: true, opacity: ct.glowScale, blending: glowBlend, depthWrite: false }));
            sprite.scale.setScalar(second ? 0.6 : 0.9);
            g.add(sprite);
            particles.push({ curve, sprite, t: second ? ((idx * 0.37) + 0.5) % 1 : (idx * 0.37) % 1, speed: 0.004 + Math.random() * 0.004 });
          }
          w.particles.push(...particles);
        } else if (!on && particles.length) {
          for (const particle of particles) {
            particle.sprite.removeFromParent();
            particle.sprite.material.dispose();
          }
          const removed = new Set(particles);
          w.particles = w.particles.filter((particle) => !removed.has(particle));
          particles = [];
        }
      };
      setActive(active);
      edgeUpdaters.push(() => {
        line.material.color.copy(e.color);
        for (const particle of particles) particle.sprite.material.color.copy(e.color);
        if (active !== e.active) {
          active = e.active;
          setActive(active);
        }
      });
    });
    updaters.push(() => { for (const update of edgeUpdaters) update(); });

    const nameOf = (id) => state.agents.find((a) => a.id === id)?.name || "agent";
    flows.forEach((h, idx) => {
      const from = agentPos.get(h.fromAgentId);
      const to = agentPos.get(h.toAgentId);
      if (!from || !to) return;
      const mid = from.clone().add(to).multiplyScalar(0.5);
      mid.y += 3.2;
      const curve = new THREE.QuadraticBezierCurve3(from, mid, to);
      const color = new THREE.Color(HANDOFF_COLORS[h.kind] || HANDOFF_COLORS.handoff);
      const tube = new THREE.Mesh(
        new THREE.TubeGeometry(curve, 28, 0.055, 6, false),
        new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.72 }),
      );
      tube.userData.pick = {
        kind: "handoff",
        id: h.id,
        issueId: h.issueId,
        fromName: nameOf(h.fromAgentId),
        toName: nameOf(h.toAgentId),
        kindName: h.kind,
        issueIdentifier: h.issueIdentifier || "",
        title: h.title || "",
        when: timeKyiv(h.at),
        name: nameOf(h.fromAgentId) + " → " + nameOf(h.toAgentId),
      };
      g.add(tube);
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: w.glow, color, transparent: true, opacity: ct.glowScale, blending: glowBlend, depthWrite: false }));
      sprite.scale.setScalar(1.15);
      g.add(sprite);
      w.particles.push({ curve, sprite, t: (idx * 0.23) % 1, speed: 0.007 });
    });
  }, [state, heatmap, theme]);

  const preset = (name) => {
    const w = world.current; if (!w) return;
    w.camera.position.set(...PRESETS[name].pos);
    w.controls.target.set(...PRESETS[name].target);
  };

  return (
    <div className="h-full relative swarm3d-bg">
      <div ref={mountRef} className="graph-stage" />
      <div className="graph-toolbar select-none">
        <SceneSwitch allow3d={allow3d} sceneMode={sceneMode} setSceneMode={setSceneMode} showLabels={showLabels} setShowLabels={setShowLabels} heatmap={heatmap} setHeatmap={setHeatmap} />
        <button type="button" onClick={() => setAutoRotate((v) => !v)} className={"inline-flex items-center gap-1 mono text-[11px] h-7 px-2.5 rounded-md border glass " + (autoRotate ? "text-orange-300 border-accent/40" : "text-white/60 hover:text-white")}><RotateCw size={14} strokeWidth={1.75} />auto-rotate {autoRotate ? "on" : "off"}</button>
        {Object.keys(PRESETS).map((p) => <button type="button" key={p} onClick={() => preset(p)} className="mono text-[11px] h-7 px-2.5 rounded-md glass text-white/60 hover:text-white">{p}</button>)}
        <button type="button" onClick={() => preset("iso")} className="mono text-[11px] h-7 px-2.5 rounded-md glass text-white/60 hover:text-white">reset</button>
      </div>
      <div className="graph-hint">
        {state.mode === "idle" && <div className="glass graph-chip px-3 py-1.5 mono text-[10px] text-white/70">{state.adapter?.id === "local" ? "swarm idle — local CLI runner" : state.adapter?.id === "demo" ? "swarm idle — demo sandbox" : "swarm idle — live Paperclip topology"}</div>}
        <div className="glass graph-chip px-3 py-2 mono text-[10px] text-white/60 space-y-0.5" title="Hub = project · sphere = agent · octahedron = open issue · arc = handoff · drag to orbit · scroll to zoom">
          {!heatmap && <div><span className="inline-block w-2 h-2 rounded-full mr-1.5 align-middle" style={{ background: statusColor("running") }} />running · <span className="inline-block w-2 h-2 rounded-full mr-1.5 align-middle" style={{ background: statusColor("idle") }} />idle · <span className="inline-block w-2 h-2 rounded-full mr-1.5 align-middle" style={{ background: statusColor("paused") }} />paused · <span className="inline-block w-2 h-2 rounded-full mr-1.5 align-middle" style={{ background: statusColor("error") }} />error</div>}
          <div>hub = project · sphere = agent · octahedron = open issue · arc = handoff · drag to orbit · scroll to zoom</div>
        </div>
      </div>
      {hover?.kind === "handoff" && (
        <div className="graph-hover glass px-3 py-2 mono text-[11px] space-y-0.5" role="tooltip">
          <div className="inline-flex items-center gap-1">{hover.fromName} <ArrowRight size={14} strokeWidth={1.75} /> {hover.toName}</div>
          <div className="text-accent">{hover.kindName} · {hover.issueIdentifier}</div>
          <div className="text-white/80 truncate" title={hover.title}>{hover.title}</div>
          <div className="text-white/40">{hover.when}</div>
        </div>
      )}
      {hover && hover.kind !== "handoff" && <div className="graph-hover glass px-3 py-1.5 mono text-[11px] truncate">{hover.kind}: {hover.name || state.issues.find((i) => i.id === hover.id)?.identifier}</div>}
    </div>
  );
}

export default SwarmCanvas;
