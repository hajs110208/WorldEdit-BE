import { Player, system } from "@minecraft/server";
import { PlayerUtil } from "@modules/player_util";
import { RawText, Server, Vector, axis, regionBounds } from "@notbeer-api";
import { plotCurve, plotLine } from "server/commands/region/paths_func";
import { PlayerSession } from "server/sessions";
import { Tool } from "./base_tool";
import { Tools } from "./tool_manager";
import { print, snap } from "server/util";
import { Jobs } from "@modules/jobs";
import { SphereShape } from "server/shapes/sphere";
import { CylinderShape } from "server/shapes/cylinder";
import { PyramidShape } from "server/shapes/pyramid";
import { lineParticles, OutlineParticle } from "server/shapes/base_shape";
import { HotbarUI } from "@modules/hotbar_ui";

function spawnOutline(player: Player, particles: OutlineParticle[]) {
    for (const [id, location, variables] of particles) {
        try {
            player.spawnParticle(id, location, variables);
        } catch {
            /* pass */
        }
    }
}

abstract class GeneratorTool extends Tool {
    protected posStart = new WeakMap<PlayerSession, [Vector, string]>(); // [location, dimension type]

    protected baseUse(player: Player, session: PlayerSession, loc?: Vector) {
        if (Server.player.isSneaking(player)) {
            Server.uiForms.show("$selectGenMode", player);
            return true;
        }

        if (session.globalPattern.empty()) throw "worldEdit.selectionFill.noPattern";
        if (!this.posStart.has(session)) {
            if (loc) this.posStart.set(session, [loc, player.dimension.id]);
            return true;
        }
        return false;
    }

    protected baseTick(player: Player, session: PlayerSession) {
        if (system.currentTick % 5 !== 0 || !this.posStart.has(session) || !session.drawOutlines || this.posStart.get(session)[1] !== player.dimension.id) {
            return true;
        }

        if (this.posStart.get(session)[1] !== player.dimension.id) {
            this.posStart.delete(session);
            return true;
        }
        return false;
    }

    protected traceForPos(player: Player) {
        return PlayerUtil.traceForBlock(player, 8);
    }

    protected getFirstPos(session: PlayerSession) {
        return this.posStart.get(session)[0];
    }

    protected clearFirstPos(session: PlayerSession) {
        return this.posStart.delete(session);
    }

    stopHold(_: Player, session: PlayerSession) {
        this.posStart.delete(session);
    }

    drop(_: Player, session: PlayerSession) {
        this.posStart.delete(session);
    }
}

class DrawLineTool extends GeneratorTool {
    permission = "worldedit.region.line";

    *commonUse(player: Player, session: PlayerSession, loc?: Vector) {
        if (this.baseUse(player, session, loc)) return;

        const pos1 = this.getFirstPos(session);
        const pos2 = this.traceForPos(player);
        const [start, end] = regionBounds([pos1, pos2]);
        this.clearFirstPos(session);

        const pattern = session.globalPattern.withContext(session, [start, end]);
        const mask = session.globalMask.withContext(session);

        const history = session.history;
        const record = history.record();
        let count: number;
        try {
            yield* history.trackRegion(record, start, end);
            count = 0;
            for (const point of plotLine(pos1, pos2)) {
                const block = yield* Jobs.loadBlock(point);
                if (mask.matchesBlock(block) && pattern.setBlock(block)) count++;
                yield;
            }
            yield* history.commit(record);
        } catch (e) {
            history.cancel(record);
            throw e;
        }

        print(RawText.translate("commands.wedit:blocks.created").with(`${count}`), player, true);
    }

    tick(player: Player, session: PlayerSession) {
        if (this.baseTick(player, session)) return;

        let lineStart = this.getFirstPos(session);
        const lineEnd = this.traceForPos(player);
        const length = lineEnd.sub(lineStart).length;
        if (length > 32) lineStart = lineEnd.add(lineStart.sub(lineEnd).normalized().mul(32)).floor();

        spawnOutline(player, lineParticles(lineStart.add(0.5), lineEnd.add(0.5)));
    }

    useOn = this.commonUse;
    use = this.commonUse;
}
Tools.register(DrawLineTool, "draw_line", "wedit:draw_line");

class DrawCurveTool extends GeneratorTool {
    permission = "worldedit.region.curve";

    paths = new Map<PlayerSession, Vector[]>();

    *commonUse(player: Player, session: PlayerSession, loc?: Vector) {
        if (this.baseUse(player, session, loc)) return;

        if (!this.paths.has(session)) this.paths.set(session, []);
        const points = this.paths.get(session);

        const nextPoint = this.traceForPos(player);
        if (!points.length || !Vector.equals(points[points.length - 1], nextPoint)) {
            points.push(nextPoint);
            return;
        }

        points.unshift(this.getFirstPos(session));
        this.clearFirstPos(session);
        this.paths.delete(session);

        const history = session.history;
        const record = history.record();
        let count: number;
        try {
            const blocks = yield* plotCurve(points);
            const [start, end] = regionBounds(blocks);

            const pattern = session.globalPattern.withContext(session, [start, end]);
            const mask = session.globalMask.withContext(session);

            yield* history.trackRegion(record, start, end);
            count = 0;
            for (const point of blocks) {
                const block = yield* Jobs.loadBlock(point);
                if (mask.matchesBlock(block) && pattern.setBlock(block)) count++;
                yield;
            }
            yield* history.commit(record);
        } catch (e) {
            history.cancel(record);
            throw e;
        }

        print(RawText.translate("commands.wedit:blocks.created").with(`${count}`), player, true);
    }

    tick(player: Player, session: PlayerSession) {
        if (this.baseTick(player, session)) return;
        if (this.paths.has(session) && !this.getFirstPos(session)) this.paths.delete(session);

        const points = this.paths.get(session)?.slice() ?? [];
        const nextPoint = this.traceForPos(player);
        if (!points.length || !Vector.equals(points[points.length - 1], nextPoint)) points.push(nextPoint);
        points.unshift(this.getFirstPos(session));

        const curve = Array.from(plotCurve(points)).map((point) => Vector.from(point).add(0.5));
        spawnOutline(
            player,
            curve.flatMap((point, i) => (i ? lineParticles(curve[i - 1], point) : []))
        );
    }

    useOn = this.commonUse;
    use = this.commonUse;
}
Tools.register(DrawCurveTool, "draw_curve", "wedit:draw_curve");

class DrawSphereTool extends GeneratorTool {
    permission = "worldedit.generation.sphere";

    *commonUse(player: Player, session: PlayerSession, loc?: Vector) {
        if (this.baseUse(player, session, loc)) return;

        const center = this.getFirstPos(session);
        const radius = Math.floor(this.traceForPos(player).sub(center).length);
        const sphereShape = new SphereShape(radius);
        const pattern = session.globalPattern.withContext(session, sphereShape.getRegion(center));
        this.clearFirstPos(session);

        const count = yield* Jobs.run(session, 2, sphereShape.generate(center, pattern, null, session));
        print(RawText.translate("commands.wedit:blocks.created").with(`${count}`), player, true);
    }

    tick(player: Player, session: PlayerSession) {
        if (this.baseTick(player, session)) return;

        const center = this.getFirstPos(session);
        const radius = Math.floor(center.sub(this.traceForPos(player)).length) + 0.5;

        const axes: [Vector, axis][] = [
            [new Vector(0, 1, 0), "x"],
            [new Vector(1, 0, 0), "y"],
            [new Vector(0, 1, 0), "z"],
        ];
        const resolution = Math.max(snap(Math.min(radius * 2 * Math.PI, 36), 4), 8);

        for (const [vec, axis] of axes) {
            const circle: Vector[] = [];
            for (let i = 0; i < resolution; i++) {
                const point: Vector = vec.rotate((i / resolution) * 360, axis);
                circle.push(point.mul(radius).add(center).add(0.5));
            }
            spawnOutline(
                player,
                circle.flatMap((point, i) => lineParticles(point, circle[(i + 1) % circle.length]))
            );
        }
    }

    useOn = this.commonUse;
    use = this.commonUse;
}
Tools.register(DrawSphereTool, "draw_sphere", "wedit:draw_sphere");

class DrawCylinderTool extends GeneratorTool {
    permission = "worldedit.generation.cyl";

    *commonUse(player: Player, session: PlayerSession, loc?: Vector) {
        if (this.baseUse(player, session, loc)) return;

        const [shape, center] = this.getShape(player, session);
        const pattern = session.globalPattern.withContext(session, shape.getRegion(center));
        this.clearFirstPos(session);

        const count = yield* Jobs.run(session, 2, shape.generate(center, pattern, null, session));

        print(RawText.translate("commands.wedit:blocks.created").with(`${count}`), player, true);
    }

    tick(player: Player, session: PlayerSession) {
        if (this.baseTick(player, session)) return;

        const [shape, loc] = this.getShape(player, session);
        shape.draw(player, loc);
    }

    getShape(player: Player, session: PlayerSession): [CylinderShape, Vector] {
        const center = this.getFirstPos(session).clone();
        const pos2 = this.traceForPos(player);
        const radius = Math.floor(pos2.sub(center).mul([1, 0, 1]).length);
        let height = pos2.y - center.y + 1;
        if (height < 1) {
            center.y += height;
            height = -height + 1;
        }
        return [new CylinderShape(height * 2, radius), center];
    }

    useOn = this.commonUse;
    use = this.commonUse;
}
Tools.register(DrawCylinderTool, "draw_cylinder", "wedit:draw_cylinder");

class DrawPyramidTool extends GeneratorTool {
    permission = "worldedit.generation.pyramid";

    *commonUse(player: Player, session: PlayerSession, loc?: Vector) {
        if (this.baseUse(player, session, loc)) return;

        const [shape, center] = this.getShape(player, session);
        const pattern = session.globalPattern.withContext(session, shape.getRegion(center));
        this.clearFirstPos(session);

        const count = yield* Jobs.run(session, 2, shape.generate(center, pattern, null, session));

        print(RawText.translate("commands.wedit:blocks.created").with(`${count}`), player, true);
    }

    tick(player: Player, session: PlayerSession) {
        if (this.baseTick(player, session)) return;

        const [shape, loc] = this.getShape(player, session);
        shape.draw(player, loc);
    }

    getShape(player: Player, session: PlayerSession): [PyramidShape, Vector] {
        const center = this.getFirstPos(session).clone();
        const pos2 = this.traceForPos(player);
        const size =
            Math.max(
                ...pos2
                    .sub(center)
                    .toArray()
                    .map((v, i) => (i !== 1 ? Math.abs(v) : v))
            ) + 1;
        return [new PyramidShape(size), center];
    }

    useOn = this.commonUse;
    use = this.commonUse;
}
Tools.register(DrawPyramidTool, "draw_pyramid", "wedit:draw_pyramid");

class DrawLoftTool extends Tool {
    permission = "worldedit.generation.shape";

    use(player: Player) {
        if (Server.player.isSneaking(player)) {
            Server.uiForms.show("$selectGenMode", player);
        } else {
            HotbarUI.show("$loftManager", player);
        }
    }
}
Tools.register(DrawLoftTool, "draw_loft", "wedit:draw_loft");
