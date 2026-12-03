import { describe, expect, it } from "vitest";
import { htmlToText } from "../src/shared/mail/text";

describe("mail as plain text (TASK-157)", () => {
	it("keeps the words, drops tags, scripts and styles, decodes entities", () => {
		expect(htmlToText("<p>Hello <b>Sara</b>,</p><p>Your order &amp; receipt&#33;</p><script>alert(1)</script><style>p{}</style>")).toBe("Hello Sara,\nYour order & receipt!");
		expect(htmlToText("<table><tr><td>Item</td><td>Price</td></tr></table>")).toBe("Item Price");
		expect(htmlToText("a<br>b<!-- hidden -->")).toBe("a\nb");
	});
});
