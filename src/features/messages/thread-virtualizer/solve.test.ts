import { describe, expect, it } from "vitest";
import {
  nearShiftEdge,
  SHIFT_EDGE_MARGIN,
  solveScrollTransition,
  type ScrollTransitionInput,
} from "./solve";

const baseInput = (
  overrides: Partial<ScrollTransitionInput> = {},
): ScrollTransitionInput => ({
  mode: "reading",
  physicalReadback: 1000,
  legalMax: 4000,
  extentChange: 0,
  scrollShift: 0,
  origin: 100,
  total: 4500,
  activeInput: false,
  deferCorrection: true,
  upward: 0,
  desiredLandmark: 1000,
  ...overrides,
});

describe("solveScrollTransition", () => {
  it("snaps to bottom in following mode and releases any active shift", () => {
    expect(
      solveScrollTransition(
        baseInput({
          mode: "following",
          physicalReadback: 3800,
          legalMax: 4200,
          scrollShift: 150,
          desiredLandmark: 3800,
        }),
      ),
    ).toEqual({
      mode: "following",
      shift: 0,
      target: 4350,
    });
  });

  it("never lets a shrink near the bottom flip reading mode into following", () => {
    expect(
      solveScrollTransition(
        baseInput({
          mode: "reading",
          physicalReadback: 3500,
          legalMax: 3500,
          extentChange: -400,
          desiredLandmark: 3500,
        }),
      ),
    ).toEqual({
      mode: "reading",
      shift: 0,
      target: 3500,
    });

    // Even during active input when shrinking clamps naturalTarget past naturalMax.
    expect(
      solveScrollTransition(
        baseInput({
          mode: "reading",
          activeInput: true,
          physicalReadback: 3450,
          legalMax: 3500,
          extentChange: -200,
          desiredLandmark: 3450,
        }),
      ),
    ).toEqual({
      mode: "reading",
      shift: 0,
      target: 3450,
    });
  });

  it("defers reading corrections into scrollShift during active input and solves negative deltas in natural coordinates", () => {
    // Upstream prepend of +500px during active fling: hold physicalReadback, absorb +500 into shift.
    expect(
      solveScrollTransition(
        baseInput({
          mode: "reading",
          activeInput: true,
          physicalReadback: 1200,
          legalMax: 4500,
          desiredLandmark: 1700,
        }),
      ),
    ).toEqual({
      mode: "reading",
      shift: 500,
      target: 1200,
    });

    // Negative measurement delta under a positive deferred shift stays valid in natural coordinates.
    expect(
      solveScrollTransition(
        baseInput({
          mode: "reading",
          activeInput: true,
          physicalReadback: 400,
          legalMax: 6500,
          extentChange: -600,
          scrollShift: 2500,
          origin: 200,
          total: 10000,
          upward: 10,
          desiredLandmark: -200,
        }),
      ),
    ).toEqual({
      mode: "reading",
      shift: 1900,
      target: 400,
    });

    // When naturalTarget < 0, flush shift immediately.
    expect(
      solveScrollTransition(
        baseInput({
          mode: "reading",
          activeInput: true,
          physicalReadback: 400,
          legalMax: 6500,
          extentChange: -600,
          scrollShift: 100,
          origin: 200,
          total: 10000,
          upward: 10,
          desiredLandmark: -150,
        }),
      ),
    ).toEqual({
      mode: "reading",
      shift: 0,
      target: -50,
    });
  });

  it("flushes scrollShift when input settles, deferral is disabled, or approaching the 96px shift edge", () => {
    // Settled input flushes shift back into scrollTop.
    expect(
      solveScrollTransition(
        baseInput({
          mode: "reading",
          activeInput: false,
          physicalReadback: 1000,
          scrollShift: 300,
          desiredLandmark: 1000,
        }),
      ),
    ).toEqual({
      mode: "reading",
      shift: 0,
      target: 1300,
    });

    // deferCorrection === false (e.g. active wheel glide) does not defer and flushes existing shift.
    expect(
      solveScrollTransition(
        baseInput({
          mode: "reading",
          activeInput: true,
          deferCorrection: false,
          physicalReadback: 1000,
          scrollShift: 0,
          desiredLandmark: 1250,
        }),
      ),
    ).toEqual({
      mode: "reading",
      shift: 0,
      target: 1250,
    });

    // Within 96px of top edge (origin=100, top=196 => top - origin === 96): flushes shift.
    expect(nearShiftEdge(200, 100 + SHIFT_EDGE_MARGIN, 100, 2000)).toBe(true);
    expect(nearShiftEdge(200, 100 + SHIFT_EDGE_MARGIN + 1, 100, 2000)).toBe(
      false,
    );
    expect(
      solveScrollTransition(
        baseInput({
          mode: "reading",
          activeInput: true,
          physicalReadback: 196,
          origin: 100,
          scrollShift: 200,
          desiredLandmark: 196,
        }),
      ),
    ).toEqual({
      mode: "reading",
      shift: 0,
      target: 396,
    });

    // Total shrinking below active positive shift also triggers edge flush.
    expect(nearShiftEdge(500, 2000, 100, 500)).toBe(true);
  });

  it("protects the unread boundary against tail growth and only promotes to following when settled", () => {
    // Subpixel cover rounding: tail growth that would push unread line above cover drops following -> reading.
    expect(
      solveScrollTransition(
        baseInput({
          mode: "following",
          physicalReadback: 80,
          legalMax: 300,
          origin: 0,
          total: 600,
          desiredLandmark: 80,
          unread: {
            top: 59.75,
            cover: 60,
            measuredToEnd: true,
            tailGrew: true,
            viewport: 500,
          },
        }),
      ),
    ).toEqual({
      mode: "reading",
      shift: 0,
      target: 80,
    });

    // When all unread replies are measured and fit to the bottom, promote reading -> following.
    expect(
      solveScrollTransition(
        baseInput({
          mode: "reading",
          physicalReadback: 300,
          legalMax: 300,
          desiredLandmark: 300,
          unread: {
            top: 60,
            cover: 60,
            measuredToEnd: true,
            tailGrew: false,
            viewport: 500,
          },
        }),
      ).mode,
    ).toBe("following");

    // Never promote when activeInput or upward motion is active.
    for (const block of [{ activeInput: true }, { upward: 5 }] as const) {
      expect(
        solveScrollTransition(
          baseInput({
            mode: "reading",
            physicalReadback: 300,
            legalMax: 300,
            desiredLandmark: 300,
            unread: {
              top: 60,
              cover: 60,
              measuredToEnd: true,
              tailGrew: false,
              viewport: 500,
            },
            ...block,
          }),
        ).mode,
      ).toBe("reading");
    }
  });
});
