import { BlockVolumeBase } from "@minecraft/server";
import { boxParticles, OutlineParticle, Shape } from "server/shapes/base_shape.js";
import { Vector } from "@notbeer-api";

export class VolumeShape extends Shape {
    private volume: BlockVolumeBase;
    protected customHollow = false;

    constructor(volume: BlockVolumeBase) {
        super();
        this.volume = volume;
    }

    public getRegion(loc: Vector): [Vector, Vector] {
        const min = Vector.from(this.volume.getMin()).add(loc);
        const max = Vector.from(this.volume.getMax()).add(loc);
        return [min, max];
    }

    public getYRange(): [number, number] | void {
        throw new Error("Method not implemented.");
    }

    protected prepGeneration() {}

    protected getOutline(): OutlineParticle[] {
        return boxParticles(Vector.from(this.volume.getMin()), Vector.from(this.volume.getMax()).add(1));
    }

    protected inShape(relLoc: Vector): boolean {
        return this.volume.isInside(relLoc);
    }
}
