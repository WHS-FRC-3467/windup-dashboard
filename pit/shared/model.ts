/** The robot's 3D model, and the notes pinned to its parts. */
import { z } from "zod";

/** Written next to the light copy of the model. */
export const modelInfoSchema = z.object({
  /** The robot's name, like "2026 Perry". Notes belong to a robot, so next year's starts with none. */
  name: z.string().min(1).max(100),
  parts: z.number().int(),
  triangles: z.number(),
  /** Changes with the file, so the TV loads the new one. */
  version: z.number(),
});
export type ModelInfo = z.infer<typeof modelInfoSchema>;

const coordinate = z.number().min(-10).max(10);
export const newNoteSchema = z.object({
  /** The part's name in CAD, like "3467-2026-B-0417". */
  part: z.string().trim().min(1).max(200),
  text: z.string().trim().min(1, "Type a note").max(500),
  /** Where it is pinned, in the model's own meters. */
  at: z.tuple([coordinate, coordinate, coordinate]),
});
export type NewNote = z.infer<typeof newNoteSchema>;

export interface Note extends NewNote {
  id: number;
  createdAt: number;
  /** null while it still needs doing. */
  doneAt: number | null;
}

export interface ModelState {
  /** null when no model is installed. */
  model: ModelInfo | null;
  /** Open notes, oldest first, then the newest done ones. */
  notes: Note[];
}

/** "3467-2026-A-0200 <1>" to "3467-2026-A-0200": Onshape numbers each copy of a part. */
export const partName = (name: string) => name.replace(/\s*<\d+>$/, "").trim();
