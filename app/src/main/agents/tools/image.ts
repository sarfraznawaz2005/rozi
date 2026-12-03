import { writeFile } from "node:fs/promises";
import { z } from "zod";
import { newFileInWorkdir } from "./write-document";
import { defineTool, markImageTool, type ToolDef } from "./registry";

/**
 * generate_image (TASK-109): the one image tool, owner-approved as a marked exception to the image ban.
 * - A run gets it only while "Make images with AI" is on: main removes it from the run's tools when the
 *   switch is off, and main refuses every image call when the switch is off (two gates).
 * - The image is made in main with the owner's image provider and counted in the daily limit and the money cap.
 * - Never Urdu (or any Arabic-script text) in an AI image: Rozi adds Urdu on top as real text.
 * - The owner discloses AI to the customer. No exclusive rights promise.
 */
export const IMAGE_TOOL = "generate_image";
export const IMAGE_SIZES = ["1024x1024", "1024x1536", "1536x1024"] as const;
const ARABIC_SCRIPT = /[؀-ۿݐ-ݿﭐ-﷿ﹰ-﻿]/;

export const ImageInput = z.object({
	prompt: z.string().trim().min(10).max(1500).describe("What the image shows, in English. No words or letters in the image: text goes on top later."),
	size: z.enum(IMAGE_SIZES).default("1024x1024"),
	path: z.string().trim().min(6).max(200).describe('Where to save it, relative to your work folder, ending with .png: "logo-1.png".'),
});
export type ImageInput = z.infer<typeof ImageInput>;

/** Main's answer: the PNG bytes as base64. */
export type MakeImage = (input: { prompt: string; size: string }) => Promise<{ base64: string }>;

export function checkImagePrompt(prompt: string): void {
	if (ARABIC_SCRIPT.test(prompt) || /\burdu\b/i.test(prompt))
		throw new Error("Never put Urdu in an AI image. Make the image with no text; Rozi adds the Urdu on top as real text.");
}

export function imageTool(make: MakeImage): ToolDef<typeof ImageInput> {
	return defineTool(
		markImageTool({
			name: IMAGE_TOOL,
			description:
				"Makes one image with the owner's AI image provider and saves it as a PNG in your work folder. It costs money and counts against the daily limit: make only the images the task needs. No text in the image, never Urdu. Do not promise the customer exclusive rights to an AI image.",
			input: ImageInput,
			approval: "none",
			artifact: true,
			timeoutMs: 180_000,
			handler: async (input, ctx) => {
				if (!ctx.workdir) throw new Error("This run has no work folder, so it cannot save images.");
				checkImagePrompt(input.prompt);
				const file = await newFileInWorkdir(ctx.workdir, input.path, ".png");
				const { base64 } = await make({ prompt: input.prompt, size: input.size });
				await writeFile(file, Buffer.from(base64, "base64"));
				return { saved: input.path, note: "AI-made image. The owner tells the customer AI helped." };
			},
		}),
	);
}
