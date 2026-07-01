import { jsx as _jsx, Fragment as _Fragment, jsxs as _jsxs } from "react/jsx-runtime";
import * as React from 'react';
import CrazyGLWrapper, { useContent, useHeroAnimationFrame, useHeroReady, createDeterministicRandom, } from '@crazygl/core';
import metadata from './metadata.json';
import './style.css';
/* ─────────────────────────────────────────────────────────────────────────
   Galaxy Tunnel — single-pass instanced WebGL POINTS w/ velocity trails

   Physics statement
     A cylindrical particle cloud (radius r in [0, spread], depth z in
     [0, TUNNEL_DEPTH]) is observed by a camera flying forward at constant
     u_speed. Each particle's apparent z relative to camera = mod(zStart -
     cameraZ, D). Projection is the standard pinhole model: screen.xy =
     worldPos.xy / z. Forward motion of the camera at z=ZERO maps a particle
     toward the screen edge as z shrinks — which produces the radial
     "streak from centre outward" look characteristic of a hyperspace tunnel.

     Velocity-streak rendering is done by emitting TWO vertices per
     particle (head + tail). The tail represents WHERE THIS PARTICLE WAS one
     frame-step ago (in camera space): tail.z = head.z + (u_trail *
     timestep * speedFactor). After perspective division, that earlier z
     projects closer to the centre, so the line from tail→head sweeps
     radially outward — visually identical to motion blur.

   Mandatory near-plane fade
     `depth = max(NEAR, z)` alone would freeze near-plane particles in a
     huge clamped state for `NEAR / speed` seconds. We pair it with
     `nearFade = smoothstep(NEAR_FADE_END, NEAR_FADE_START, z)` and
     `alpha *= nearFade` so they fade out smoothly before reaching the
     near plane and wrap invisibly to the back. See SKILL.md "Particle
     field / galaxy / tunnel".

   Coordinate spaces in this shader
     a_pos.xyz — base particle data: (radial fraction 0..1, theta, zStart)
     worldPos  — camera-space 3D (camera at origin, looks down -Z)
     screen    — clip-space xy in [-aspect..aspect] × [-1..1] before aspect
                 correction → [-1..1]² after dividing x by aspect
     u_input   — pointer in [0,1] (top-left origin, Y FLIPPED vs world)

   References
     - Star Wars / Star Trek hyperspace effect: classic streaks from
       constant-velocity flythrough projection.
     - three.js examples/webgl_points_dynamic — instanced points pattern.
   ───────────────────────────────────────────────────────────────────────── */
const VERT = `#version 300 es
in float a_isTail;        // 0 = head, 1 = tail point
in vec3  a_pos;           // base position: (radial frac, theta, zStart)
in float a_seed;          // per-particle randomization

uniform vec2  u_resolution;
uniform float u_time;
uniform float u_speed;
uniform float u_spread;
uniform float u_trail;
uniform float u_particleSize;
uniform float u_swirl;
uniform vec2  u_input;
uniform float u_inputActive;

out float v_depth;
out float v_seed;
out float v_isTail;
out float v_nearFade;
out float v_radialDist;   // radial distance from screen centre — used to brighten outer streaks

const float TUNNEL_DEPTH = 32.0;
const float NEAR = 0.1;
// Particles begin fading to invisible once their z drops below NEAR_FADE_START
// so they never freeze visible-and-clamped at the near plane.
const float NEAR_FADE_END   = 0.05;
const float NEAR_FADE_START = 2.2;

void main() {
	// Decode base parameters.
	float baseRadius = a_pos.x * u_spread;
	float theta = a_pos.y;
	float zStart = a_pos.z;

	// Camera moves forward at u_speed * SPEED_SCALE units/sec.
	float cameraZ = u_time * u_speed * 6.0;
	// Particle's cycling depth in [0, TUNNEL_DEPTH).
	float z = mod(zStart - cameraZ, TUNNEL_DEPTH);

	// Tail position: same particle a 'trail dt' ago in camera time. Because
	// the camera moved forward by u_speed * dt, the tail z is HEAD z plus
	// that distance (i.e. the tail is further back). Trail length is
	// modulated by depth so close particles get a longer visual streak
	// (they are traversing more pixels per unit time). The constant is
	// tuned so close particles (z~1) get a tail offset roughly equal to
	// their head radius — fast hyperspace blur. Far particles (z>10)
	// barely streak — they read as background stars.
	float tailDt = u_trail * 0.35 * u_speed;
	float trailZ = tailDt * (0.4 + 0.9 / max(0.6, z));
	if (a_isTail > 0.5) z += trailZ;

	// Per-particle swirl plus a global rotation that scales with z (deeper
	// particles rotate more for a galactic-arm feel).
	float swirlPhase = a_seed * 6.2831;
	float wob = sin(u_time * 0.6 + swirlPhase) * 0.04;
	float r = baseRadius * (1.0 + wob);
	float rot = (z / TUNNEL_DEPTH) * u_swirl * 6.2831 + u_time * 0.05 * u_swirl;
	float ct = cos(theta + rot);
	float st = sin(theta + rot);

	vec3 worldPos = vec3(ct * r, st * r, -z);

	// Pointer parallax — camera shifts laterally toward pointer. Effect
	// stronger near the back of the tunnel for a real parallax read.
	if (u_inputActive > 0.5) {
		vec2 ptr = (u_input - 0.5) * 2.0;
		worldPos.xy += ptr * 0.22 * (z / TUNNEL_DEPTH);
	}

	// Perspective projection. depth here is camera-space distance (positive).
	float aspect = u_resolution.x / u_resolution.y;
	float depth = max(NEAR, -worldPos.z);
	vec2 screen = worldPos.xy / depth;
	screen.x /= aspect;

	gl_Position = vec4(screen, 0.0, 1.0);
	// Point size shrinks with depth (perspective scale). The tail is smaller
	// so the streak reads as a tapering motion blur rather than a doubled point.
	gl_PointSize = clamp(120.0 / depth, 1.0, 140.0)
	             * u_particleSize
	             * (a_isTail > 0.5 ? 0.45 : 1.0);

	v_depth = depth;
	v_seed = a_seed;
	v_isTail = a_isTail;
	v_radialDist = length(screen);
	// Fade out as the particle approaches the camera so it never sits "stuck"
	// at the near plane visible-but-frozen. Uses the unclamped raw z, not the
	// clamped depth, so the fade tracks reality.
	v_nearFade = smoothstep(NEAR_FADE_END, NEAR_FADE_START, z);
}`;
const FRAG = `#version 300 es
precision highp float;
in float v_depth;
in float v_seed;
in float v_isTail;
in float v_nearFade;
in float v_radialDist;
out vec4 outColor;

uniform vec3  u_particle;
uniform vec3  u_accent;
uniform vec3  u_fog;
uniform float u_bloom;
uniform float u_fogDensity;
uniform float u_hueCycle;
uniform float u_hotProbability;
uniform float u_time;

// Hue rotation in HSV-ish space.
vec3 hueRotate(vec3 c, float a) {
	const vec3 k = vec3(0.57735);
	float ca = cos(a);
	return c * ca + cross(k, c) * sin(a) + k * dot(k, c) * (1.0 - ca);
}

void main() {
	vec2 c = gl_PointCoord - vec2(0.5);
	float d = length(c);
	if (d > 0.5) discard;

	// Core + halo — soft additive splat.
	float core = pow(1.0 - d * 2.0, 3.0);
	float halo = pow(1.0 - d * 2.0, 1.0);

	// "Hot" particles — rare, brighter, accent-leaning.
	float hot = step(1.0 - u_hotProbability, fract(v_seed * 13.71));
	vec3 hue = mix(u_particle, u_accent, hot * 0.85);

	// Slow color cycling per particle.
	float cycle = u_hueCycle * (sin(u_time * 0.18 + v_seed * 6.2831) * 0.5);
	hue = hueRotate(hue, cycle);

	// Near particles glow hotter — that's the hyperspace-streak punch.
	float depthBoost = clamp(1.6 / (v_depth * 0.35 + 0.6), 0.0, 2.4);

	vec3 col = hue * (core * 1.9 + halo * 0.55 * u_bloom) * depthBoost;

	// Bloom contribution — broader halo on top of the core for the brightest
	// particles. The hotProb threshold gates this so a sparser starfield
	// keeps its dynamic range.
	if (u_bloom > 0.5) {
		col += hue * pow(1.0 - d * 2.0, 0.6) * 0.22 * (u_bloom - 0.5);
	}
	// Off-centre particles read brighter at the rim — sells the streak feel.
	col *= 1.0 + 0.35 * v_radialDist;

	// Depth fog — Beer-Lambert-ish exponential falloff. Fog also gates alpha
	// so back-of-tunnel particles dim into the bg rather than popping.
	float fog = 1.0 - exp(-max(0.0, v_depth - 1.5) * 0.045 * u_fogDensity);
	fog = clamp(fog, 0.0, 0.92);
	col = mix(col, u_fog, fog);

	float alpha = (core * 0.95 + halo * 0.5) * (1.0 - fog * 0.6);
	// Tail is dimmer than head — produces the tapered velocity streak.
	if (v_isTail > 0.5) alpha *= 0.42;
	alpha *= v_nearFade;
	outColor = vec4(col, alpha);
}`;
function parseHex(hex) {
    const h = hex.replace('#', '');
    const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
    const n = parseInt(full, 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
function compile(gl, type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        const err = gl.getShaderInfoLog(s);
        gl.deleteShader(s);
        throw new Error(err || 'compile failed');
    }
    return s;
}
function GalaxyTunnelHero(props) {
    const { size, input, seed, reducedMotion, backgroundColor = '#03030a', particleColor = '#deeaff', accentColor = '#f6dca2', fogColor = '#0a0a18', particleCount = 3200, speed = 0.65, spread = 1, trailLength = 1.25, particleSize = 0.65, bloom = 0.5, fogDensity = 1, swirl = 0.54, hueCycle = 0.25, hotProbability = 0.15, } = props;
    const content = useContent(props);
    useHeroReady(props);
    const canvasRef = React.useRef(null);
    const glRef = React.useRef(null);
    const programRef = React.useRef(null);
    const uRef = React.useRef({});
    const buffersRef = React.useRef(null);
    // Single effect: init GL + program + buffers together. Re-run when the
    // particle count/seed changes so buffers can be rebuilt; the program is
    // recompiled too, which is cheap.
    React.useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas)
            return;
        const gl = canvas.getContext('webgl2', { antialias: false, alpha: false });
        if (!gl)
            return;
        glRef.current = gl;
        let program = null;
        try {
            program = gl.createProgram();
            gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VERT));
            gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, FRAG));
            gl.linkProgram(program);
            if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
                throw new Error(gl.getProgramInfoLog(program) || 'link failed');
            }
            programRef.current = program;
            for (const name of [
                'u_resolution', 'u_time', 'u_speed', 'u_spread', 'u_trail',
                'u_input', 'u_inputActive',
                'u_particle', 'u_accent', 'u_fog',
                'u_particleSize', 'u_bloom', 'u_fogDensity',
                'u_swirl', 'u_hueCycle', 'u_hotProbability',
            ]) {
                uRef.current[name] = gl.getUniformLocation(program, name);
            }
            gl.useProgram(program);
        }
        catch {
            return;
        }
        // Build particle buffers.
        const n = Math.max(50, Math.min(8000, Math.floor(particleCount)));
        const rng = createDeterministicRandom(seed);
        const TUNNEL_DEPTH = 30;
        const tails = new Float32Array(n * 2);
        const positions = new Float32Array(n * 2 * 3);
        const seeds = new Float32Array(n * 2);
        for (let i = 0; i < n; i++) {
            const r = Math.sqrt(rng.range(0.05, 1.0)) * 1.4;
            const theta = rng.range(0, Math.PI * 2);
            const z = rng.range(0, TUNNEL_DEPTH);
            const s = rng.range(0, 1);
            for (let j = 0; j < 2; j++) {
                const idx = i * 2 + j;
                tails[idx] = j;
                positions[idx * 3 + 0] = r;
                positions[idx * 3 + 1] = theta;
                positions[idx * 3 + 2] = z;
                seeds[idx] = s;
            }
        }
        const vao = gl.createVertexArray();
        gl.bindVertexArray(vao);
        const make = (data, size, attribName) => {
            const buf = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, buf);
            gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
            const loc = gl.getAttribLocation(program, attribName);
            if (loc >= 0) {
                gl.enableVertexAttribArray(loc);
                gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
            }
            return buf;
        };
        const tailBuf = make(tails, 1, 'a_isTail');
        const posBuf = make(positions, 3, 'a_pos');
        const seedBuf = make(seeds, 1, 'a_seed');
        gl.bindVertexArray(null);
        buffersRef.current = { tailBuf, posBuf, seedBuf, vao, n: n * 2 };
        return () => {
            if (program)
                gl.deleteProgram(program);
            gl.deleteBuffer(tailBuf);
            gl.deleteBuffer(posBuf);
            gl.deleteBuffer(seedBuf);
            gl.deleteVertexArray(vao);
            programRef.current = null;
            buffersRef.current = null;
        };
    }, [seed, particleCount]);
    React.useEffect(() => {
        const canvas = canvasRef.current;
        const gl = glRef.current;
        if (!canvas || !gl)
            return;
        const dpr = Math.min(size.dpr, 2);
        const w = Math.max(1, Math.floor(size.width * dpr));
        const h = Math.max(1, Math.floor(size.height * dpr));
        if (canvas.width !== w)
            canvas.width = w;
        if (canvas.height !== h)
            canvas.height = h;
        gl.viewport(0, 0, w, h);
    }, [size.width, size.height, size.dpr]);
    const effSpeed = reducedMotion ? 0 : speed;
    useHeroAnimationFrame(props.rootRef, ({ elapsed }) => {
        const gl = glRef.current;
        const program = programRef.current;
        const canvas = canvasRef.current;
        const buffers = buffersRef.current;
        if (!gl || !program || !canvas || !buffers)
            return;
        const u = uRef.current;
        const [bgR, bgG, bgB] = parseHex(backgroundColor);
        const [pR, pG, pB] = parseHex(particleColor);
        const [aR, aG, aB] = parseHex(accentColor);
        const [fR, fG, fB] = parseHex(fogColor);
        gl.clearColor(bgR, bgG, bgB, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.useProgram(program);
        gl.bindVertexArray(buffers.vao);
        // Additive blending for glow stacking.
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
        gl.uniform2f(u.u_resolution, canvas.width, canvas.height);
        gl.uniform1f(u.u_time, elapsed);
        gl.uniform1f(u.u_speed, effSpeed);
        gl.uniform1f(u.u_spread, spread);
        gl.uniform1f(u.u_trail, trailLength);
        gl.uniform2f(u.u_input, input.x, 1 - input.y);
        gl.uniform1f(u.u_inputActive, input.active ? 1 : 0);
        gl.uniform3f(u.u_particle, pR, pG, pB);
        gl.uniform3f(u.u_accent, aR, aG, aB);
        gl.uniform3f(u.u_fog, fR, fG, fB);
        gl.uniform1f(u.u_particleSize, particleSize);
        gl.uniform1f(u.u_bloom, bloom);
        gl.uniform1f(u.u_fogDensity, fogDensity);
        gl.uniform1f(u.u_swirl, swirl);
        gl.uniform1f(u.u_hueCycle, hueCycle);
        gl.uniform1f(u.u_hotProbability, hotProbability);
        gl.drawArrays(gl.POINTS, 0, buffers.n);
        gl.bindVertexArray(null);
    });
    return (_jsxs(_Fragment, { children: [_jsx("crazygl-stage", { style: { background: backgroundColor }, children: _jsx("canvas", { ref: canvasRef, className: "crazygl-galaxy-canvas", "aria-hidden": "true" }) }), _jsx("crazygl-content", { children: content.node })] }));
}
export default function GalaxyTunnel(props) {
    return _jsx(CrazyGLWrapper, { hero: GalaxyTunnelHero, metadata: metadata, ...props });
}
export { metadata };
