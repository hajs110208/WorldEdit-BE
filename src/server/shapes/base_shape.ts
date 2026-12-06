import { Block, BlockVolume, BlockVolumeBase, Dimension, ListBlockVolume, MolangVariableMap, Player, Vector3 } from "@minecraft/server";
import { assertCanBuildWithin } from "@modules/assert.js";
import { Mask } from "@modules/mask.js";
import { Pattern } from "@modules/pattern.js";
import { regionIterateBlocks, regionIterateChunks, regionVolume, Vector, VectorSet } from "@notbeer-api";
import { PlayerSession } from "../sessions.js";
import { getWorldHeightLimits, snap } from "../util.js";
import { JobFunction, Jobs } from "@modules/jobs.js";

enum ChunkStatus {
    /** Empty part of the shape. */
    EMPTY,
    /** Completely filled part of the shape. */
    FULL,
    /** Partially filled part of the shape. */
    DETAIL,
}

export type shapeGenOptions = {
    hollow?: boolean;
    hollowThickness?: number;
    wall?: boolean;
    edges?: boolean;
    recordHistory?: boolean;
    ignoreGlobalMask?: boolean;
};

export type shapeGenVars = {
    // isSolidCuboid?: boolean,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    [k: string]: any;
};

// const shapeCache: Record<string, BlockVolumeBase[]> = {};

/** A particle to spawn: its id, its location, and optional Molang variables. */
export type OutlineParticle = [id: string, location: Vector, variables?: MolangVariableMap];

const LINE_PARTICLE = "wedit:selection_line";
/** Longest stretch of line a single particle covers. Longer lines are split so they don't get culled. */
const MAX_LINE_SEGMENT = 8;
/** Extra length added to each end of a line so that lines meeting at a corner close up. */
const LINE_OVERHANG = 0.02;

/**
 * Creates the particles needed to draw a straight line between two points.
 */
export function lineParticles(a: Vector, b: Vector): OutlineParticle[] {
    const delta = b.sub(a);
    const length = delta.length;
    if (length < 1e-4) return [];

    const dir = delta.normalized();
    const segments = Math.ceil(length / MAX_LINE_SEGMENT);
    const segmentLength = length / segments;

    const particles: OutlineParticle[] = [];
    for (let i = 0; i < segments; i++) {
        const variables = new MolangVariableMap();
        variables.setFloat("variable.line_length", segmentLength + LINE_OVERHANG * 2);
        variables.setFloat("variable.line_dir_x", dir.x);
        variables.setFloat("variable.line_dir_y", dir.y);
        variables.setFloat("variable.line_dir_z", dir.z);
        particles.push([LINE_PARTICLE, a.add(dir.mul(segmentLength * (i + 0.5))), variables]);
    }
    return particles;
}

/**
 * Creates the particles that draw the edges of a cube.
 * @param min The minimum corner of the cube
 * @param size The side length of the cube
 */
export function cubeParticles(min: Vector3, size = 1): OutlineParticle[] {
    const corners = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => new Vector(min.x + (i & 1 ? size : 0), min.y + (i & 2 ? size : 0), min.z + (i & 4 ? size : 0)));
    const edges: [number, number][] = [
        [0, 1],
        [2, 3],
        [4, 5],
        [6, 7],
        [0, 2],
        [1, 3],
        [4, 6],
        [5, 7],
        [0, 4],
        [1, 5],
        [2, 6],
        [3, 7],
    ];
    return edges.flatMap(([a, b]) => lineParticles(corners[a], corners[b]));
}

const FACE_VERTICAL_PARTICLE = "wedit:selection_face_vertical";
const FACE_HORIZONTAL_PARTICLE = "wedit:selection_face_horizontal";
/** Largest side length of a single face tile. Bigger faces are split so the tiles don't get culled. */
const MAX_FACE_TILE = 16;
/** How far faces are pushed outwards so they don't z-fight with block surfaces. */
const FACE_OFFSET = 0.01;

function splitSpan(start: number, length: number): [center: number, size: number][] {
    const count = Math.max(Math.ceil(length / MAX_FACE_TILE), 1);
    const size = length / count;
    return Array.from({ length: count }, (_, i) => [start + size * (i + 0.5), size]);
}

/**
 * Creates the particles that fill the faces of a box with a translucent tint.
 * @param min The minimum corner of the box
 * @param max The maximum corner of the box
 */
export function boxFaceParticles(min: Vector3, max: Vector3): OutlineParticle[] {
    const lo = Vector.from(min).sub(FACE_OFFSET);
    const hi = Vector.from(max).add(FACE_OFFSET);
    const size = hi.sub(lo);
    const particles: OutlineParticle[] = [];

    // Top and bottom faces
    for (const [cx, sx] of splitSpan(lo.x, size.x))
        for (const [cz, sz] of splitSpan(lo.z, size.z))
            for (const y of [lo.y, hi.y]) {
                const variables = new MolangVariableMap();
                variables.setFloat("variable.face_size_x", sx);
                variables.setFloat("variable.face_size_z", sz);
                particles.push([FACE_HORIZONTAL_PARTICLE, new Vector(cx, y, cz), variables]);
            }

    // Side faces
    const sides: [normal: Vector, fixed: "x" | "z", along: "x" | "z"][] = [
        [new Vector(1, 0, 0), "x", "z"],
        [new Vector(0, 0, 1), "z", "x"],
    ];
    for (const [normal, fixed, along] of sides)
        for (const [ca, sa] of splitSpan(lo[along], size[along]))
            for (const [cy, sy] of splitSpan(lo.y, size.y))
                for (const f of [lo[fixed], hi[fixed]]) {
                    const variables = new MolangVariableMap();
                    variables.setFloat("variable.face_width", sa);
                    variables.setFloat("variable.face_height", sy);
                    variables.setFloat("variable.face_normal_x", normal.x);
                    variables.setFloat("variable.face_normal_z", normal.z);
                    const pos = fixed === "x" ? new Vector(f, cy, ca) : new Vector(ca, cy, f);
                    particles.push([FACE_VERTICAL_PARTICLE, pos, variables]);
                }

    return particles;
}

/**
 * Creates the particles that draw a box: its twelve edges as lines and its faces tinted.
 * @param min The minimum corner of the box
 * @param max The maximum corner of the box
 */
export function boxParticles(min: Vector3, max: Vector3): OutlineParticle[] {
    const corners = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => new Vector(i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z));
    const edges: [number, number][] = [
        [0, 1],
        [2, 3],
        [4, 5],
        [6, 7],
        [0, 2],
        [1, 3],
        [4, 6],
        [5, 7],
        [0, 4],
        [1, 5],
        [2, 6],
        [3, 7],
    ];
    return [...edges.flatMap(([a, b]) => lineParticles(corners[a], corners[b])), ...boxFaceParticles(min, max)];
}

/**
 * A base shape class for generating blocks in a variety of formations.
 */
export abstract class Shape {
    protected static readonly ChunkStatus = ChunkStatus;

    protected abstract customHollow: boolean;

    protected shapeCacheKey: string;

    protected outlineCache: OutlineParticle[];

    private genVars: shapeGenVars;

    /**
     * Get the bounds of the shape.
     * @param loc The location of the shape
     * @return An array containing the minimum and maximum corners of the shape bounds
     */
    public abstract getRegion(loc: Vector3): [Vector, Vector];

    /**
     * Get the minimum and maximum y in a column of the shape.
     * @param x the x coordinate of the column
     * @param z the z coordinate of the column
     * @return The minimum y and maximum y if the the coordinates are within the shape; otherwise null
     */
    public abstract getYRange(x: number, z: number): [number, number] | void;

    /**
     * Prepares some variables that the shape will use when generating blocks.
     * @param genVars An object to contain variables used during shape generation ({inShape})
     * @param options Options passed from {generate}
     */
    protected abstract prepGeneration(genVars: shapeGenVars, options?: shapeGenOptions): void;

    /**
     * Generates a list of particles that when displayed, shows the shape.
     */
    protected abstract getOutline(): OutlineParticle[];

    /**
     * Deduces what kind of chunk is being processed.
     * @param relLocMin relative location of the chunks minimum block corner
     * @param relLocMax relative location of the chunks maximum block corner
     * @param genVars
     * @returns ChunkStatus
     */
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    protected getChunkStatus(relLocMin: Vector, relLocMax: Vector, genVars: shapeGenVars) {
        return ChunkStatus.DETAIL;
    }

    public draw(player: Player, loc: Vector3, isLocal = false) {
        try {
            for (const [id, pos, variables] of (this.outlineCache = this.outlineCache ?? this.getOutline())) {
                try {
                    (isLocal ? player : player.dimension).spawnParticle(id, pos.add(loc), variables);
                } catch {
                    /* pass */
                }
            }
        } catch {
            /* pass */
        }
    }

    /**
     * Returns blocks that are in the shape.
     */
    public *getBlocks(loc: Vector3, options?: shapeGenOptions): Generator<Vector3> {
        const range = this.getRegion(loc);
        this.genVars = {};
        this.prepGeneration(this.genVars, options);

        for (const block of regionIterateBlocks(...range)) {
            if (this.inShape(Vector.sub(block, loc).floor(), this.genVars)) yield block;
        }
    }

    private inShapeHollow(relLoc: Vector, genVars: shapeGenVars) {
        const block = this.inShape(relLoc, genVars);
        if (genVars.hollow && block) {
            const thickness = genVars.hollowThickness ?? 1;
            let neighbourCount = 0;
            for (const offset of [
                [0, thickness, 0],
                [0, -thickness, 0],
                [thickness, 0, 0],
                [-thickness, 0, 0],
                [0, 0, thickness],
                [0, 0, -thickness],
            ] as [number, number, number][]) {
                neighbourCount += this.inShape(relLoc.add(offset), genVars) ? 1 : 0;
            }
            return neighbourCount == 6 ? false : block;
        } else {
            return block;
        }
    }

    protected drawLine(vertices: Vector[], closedLoop = false): OutlineParticle[] {
        const edges = vertices.map((_, i) => [i, (i + 1) % vertices.length] as [number, number]);
        if (!closedLoop) edges.splice(edges.length - 1, 1);
        return this.drawShape(vertices, edges);
    }

    protected drawShape(vertices: Vector[], edges: [number, number][]): OutlineParticle[] {
        return edges.flatMap(([a, b]) => lineParticles(vertices[a], vertices[b]));
    }

    protected drawCircle(center: Vector, radius: number, axis: "x" | "y" | "z"): OutlineParticle[] {
        const vec = axis === "x" ? new Vector(0, 1, 0) : axis === "y" ? new Vector(1, 0, 0) : new Vector(0, 1, 0);
        const resolution = Math.max(snap(Math.min(radius * 2 * Math.PI, 36), 4), 8);

        const points: Vector[] = [];
        for (let i = 0; i < resolution; i++) {
            const point: Vector = vec.rotate((i / resolution) * 360, axis);
            points.push(point.mul(radius).add(center).add(0.5));
        }
        return this.drawLine(points, true);
    }

    /**
     * Tells the shape generator whether a block should generate a particular location.
     * @param relLoc a location relative to the shape's center
     * @param genVars an object containing variables created in {prepGeneration}
     * @return True if a block should be generated; false otherwise
     */
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    protected inShape(relLoc: Vector, genVars: shapeGenVars) {
        return false;
    }

    protected *calculateShape(
        dimension: Dimension,
        loc: Vector3,
        min: Vector3,
        max: Vector3,
        pattern: Pattern,
        mask: Mask
    ): Generator<JobFunction | Promise<unknown>, [(Block[] | BlockVolumeBase)[] | VectorSet<Block>, number]> {
        let progress = 0;
        let blocksAffected = 0;
        const volumes: (Block[] | BlockVolumeBase)[] = [];

        const simplePattern = pattern.isSimple();
        const simpleMask = mask.isSimple();
        const volume = regionVolume(min, max);
        const inShapeFunc = this.customHollow ? "inShape" : "inShapeHollow";

        for (const [chunkMin, chunkMax] of regionIterateChunks(min, max)) {
            yield Jobs.setProgress(progress / volume);

            const chunkStatus = this.getChunkStatus(Vector.sub(chunkMin, loc).floor(), Vector.sub(chunkMax, loc).floor(), this.genVars);
            if (chunkStatus === ChunkStatus.FULL && simpleMask) {
                const volume = regionVolume(chunkMin, chunkMax);
                progress += volume;
                blocksAffected += volume;
                volumes.push(new BlockVolume(chunkMin, chunkMax));
            } else if (chunkStatus === ChunkStatus.EMPTY) {
                const volume = regionVolume(chunkMin, chunkMax);
                progress += volume;
            } else {
                const blocks = [];
                for (const blockLoc of regionIterateBlocks(chunkMin, chunkMax)) {
                    yield Jobs.setProgress(progress / volume);
                    progress++;
                    if (this[inShapeFunc](Vector.sub(blockLoc, loc).floor(), this.genVars)) {
                        const block = yield* Jobs.loadBlock(blockLoc);
                        if (simpleMask || mask.matchesBlock(block)) {
                            blocks.push(block);
                            blocksAffected++;
                        }
                    }
                    yield;
                }
                if (blocks.length) volumes.push(simplePattern ? new ListBlockVolume(blocks) : blocks);
            }
        }

        return [volumes, blocksAffected];
    }

    /**
     * Generates a block formation at a certain location.
     * @param loc The location the shape will be generated at
     * @param pattern The pattern that the shape will be made with
     * @param mask The mask to decide where the shape will generate blocks
     * @param session The session that's using this shape
     * @param options A group of options that can change how the shape is generated
     */
    public *generate(loc: Vector, pattern: Pattern, mask: Mask | undefined, session: PlayerSession, options?: shapeGenOptions): Generator<JobFunction | Promise<unknown>, number> {
        const [min, max] = this.getRegion(loc);
        const player = session.player;
        const dimension = player.dimension;

        const [minY, maxY] = getWorldHeightLimits(dimension);
        min.y = Math.max(minY, min.y);
        max.y = Math.min(maxY, max.y);
        const canGenerate = max.y >= min.y;
        pattern = pattern.withContext(session, [min, max]);

        if (!Jobs.inContext()) assertCanBuildWithin(player, min, max);

        const history = (options?.recordHistory ?? true) ? session.history : undefined;
        const record = history?.record();

        if (!canGenerate) {
            history?.commit(record);
            yield Jobs.nextStep("commands.wedit:blocks.calculating");
            yield Jobs.nextStep("commands.wedit:blocks.generating");
            return 0;
        }

        try {
            let count = 0;
            this.genVars = {};
            this.prepGeneration(this.genVars, options);

            let activeMask = mask ?? new Mask();
            const globalMask = (options?.ignoreGlobalMask ?? false) ? new Mask() : session.globalMask;
            activeMask = (!activeMask ? globalMask : globalMask ? activeMask.intersect(globalMask) : activeMask)?.withContext(session);
            const simpleMask = activeMask.isSimple();

            // Collect blocks and areas that will be changed.
            yield Jobs.nextStep("commands.wedit:blocks.calculating");
            const [volumes, blocksAffected] = yield* this.calculateShape(dimension, loc, min, max, pattern, activeMask);

            let progress = 0;
            yield Jobs.nextStep("commands.wedit:blocks.generating");
            if (history) yield* history.trackRegion(record, min, max);
            const maskInSimpleFill = simpleMask ? activeMask : undefined;
            for (let volume of volumes) {
                yield Jobs.setProgress(progress / blocksAffected);
                if (Array.isArray(volume)) {
                    for (let block of volume) {
                        if (!block.isValid && Jobs.inContext()) block = yield* Jobs.loadBlock(loc);
                        if ((!maskInSimpleFill || maskInSimpleFill.matchesBlock(block)) && pattern.setBlock(block)) count++;
                        progress++;
                    }
                } else if (volume instanceof Block) {
                    if (!volume.isValid && Jobs.inContext()) volume = yield* Jobs.loadBlock(volume);
                    if ((!activeMask || activeMask.matchesBlock(volume)) && pattern.setBlock(volume)) count++;
                    progress++;
                } else {
                    if (Jobs.inContext()) yield* Jobs.loadArea(volume.getMin(), volume.getMax());
                    count += pattern.fillBlocks(dimension, volume, maskInSimpleFill);
                    progress += volume.getCapacity();
                }
            }

            if (history) yield* history.commit(record);
            return count;
        } catch (e) {
            history?.cancel(record);
            throw e;
        }
    }
}
