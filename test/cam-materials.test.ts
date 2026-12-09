import { describe, expect, it } from "vitest";
import { matchMaterial, thicknessText } from "../dashboard/src/apps/cam/materials";

const OPTIONS = [
  { value: "plywood", text: "Plywood" },
  { value: "aluminum", text: "Aluminum" },
  { value: "polycarbonate", text: "Polycarbonate" },
];

describe("Windup CAM: Onshape material to wizard material", () => {
  it("matches names and the usual alloy and wood names", () => {
    expect(matchMaterial("Plywood", OPTIONS)).toBe("plywood");
    expect(matchMaterial("6061 Alloy", OPTIONS)).toBe("aluminum");
    expect(matchMaterial("Aluminum 7075-T6", OPTIONS)).toBe("aluminum");
    expect(matchMaterial("Baltic Birch Plywood", OPTIONS)).toBe("plywood");
    expect(matchMaterial("Lexan", OPTIONS)).toBe("polycarbonate");
  });

  it("leaves the choice alone when nothing clearly fits", () => {
    expect(matchMaterial("Steel, Mild", OPTIONS)).toBeNull();
    expect(matchMaterial("", OPTIONS)).toBeNull();
    expect(matchMaterial(null, OPTIONS)).toBeNull();
    // Two options of one family: not a clear match.
    expect(matchMaterial("Aluminum", [{ value: "al6", text: "Aluminum 6061" }, { value: "al7", text: "Aluminum 7075" }])).toBeNull();
    // Not on this machine's list.
    expect(matchMaterial("6061 Alloy", [{ value: "plywood", text: "Plywood" }])).toBeNull();
  });

  it("writes a thickness the wizard reads: millimetres when it is a clean size, else inches", () => {
    expect(thicknessText(0.25)).toBe('0.25"'); // 6.35 mm is not a clean size
    expect(thicknessText(6 / 25.4)).toBe("6mm");
    expect(thicknessText(1.5 / 25.4)).toBe("1.5mm");
    expect(thicknessText(0.125)).toBe('0.125"');
  });
});
