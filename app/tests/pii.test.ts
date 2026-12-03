import { describe, expect, it } from "vitest";
import { CNIC_LABEL, PHONE_LABEL, removePakistanIds, scrubCustomerText } from "../src/main/privacy/pii";

const one = (s: string) => removePakistanIds(s).text;

describe("customer privacy: CNIC and Pakistan phones (TASK-071)", () => {
	it.each([
		["35202-1234567-1"],
		["3520212345671"],
		["35202 1234567 1"],
		["35202–1234567–1"], // en dash, as pasted from Word
		["۳۵۲۰۲-۱۲۳۴۵۶۷-۱"], // Urdu digits
		["٣٥٢٠٢-١٢٣٤٥٦٧-١"], // Arabic digits
	])("removes the CNIC %s", (cnic) => {
		const r = removePakistanIds(`Mera CNIC ${cnic} hai.`);
		expect(r.text).toBe(`Mera CNIC ${CNIC_LABEL} hai.`);
		expect(r).toMatchObject({ cnic: 1, phone: 0 });
	});

	it.each([
		["03001234567"],
		["0300-1234567"],
		["0300 1234567"],
		["0300 123 4567"],
		["0321-123-4567"],
		["+923001234567"],
		["+92 300 1234567"],
		["+92-300-1234567"],
		["0092 300 1234567"],
		["00923451234567"],
		["92 3001234567"],
		["۰۳۰۰۱۲۳۴۵۶۷"],
	])("removes the mobile %s", (phone) => {
		const r = removePakistanIds(`Call ${phone} today`);
		expect(r.text).toBe(`Call ${PHONE_LABEL} today`);
		expect(r).toMatchObject({ cnic: 0, phone: 1 });
	});

	it.each([["042-35761234"], ["042 3576 1234"], ["(042) 35761234"], ["021-34567890"], ["051-1234567"], ["+92 42 35761234"], ["0092-21-34567890"], ["04235761234"]])("removes the landline %s", (phone) => {
		expect(one(`Shop: ${phone}.`)).toBe(`Shop: ${PHONE_LABEL}.`);
	});

	it("keeps ordinary numbers: prices, dates, quantities, years, short codes", () => {
		const text = "Order 2 CVs for Rs 1500 on 12/05/2026. Pages: 3. Invoice 2026-114. Postal code 54000. Roll no 123456. Rs 10,000.";
		expect(removePakistanIds(text)).toEqual({ text, cnic: 0, phone: 0 });
	});

	it("finds many in one text, CNIC before phone", () => {
		const r = removePakistanIds("Ali, CNIC 35202-1234567-1, phone 0300-1234567, shop 042-35761234, wife +92 321 7654321.");
		expect(r.text).toBe(`Ali, CNIC ${CNIC_LABEL}, phone ${PHONE_LABEL}, shop ${PHONE_LABEL}, wife ${PHONE_LABEL}.`);
		expect(r).toMatchObject({ cnic: 1, phone: 3 });
	});

	it("scrubCustomerText: own rules, then email, card and IBAN; names, places and prices stay", async () => {
		const r = await scrubCustomerText(
			"My name is Ahmed from Lahore. CNIC 35202-1234567-1, call 03001234567, email ali.khan@gmail.com. Card 4111 1111 1111 1111, IBAN PK36SCBL0000001123456702. CV for Rs 1500.",
		);
		for (const leak of ["35202", "1234567", "ali.khan@gmail.com", "4111 1111", "PK36SCBL"]) expect(r.text).not.toContain(leak);
		expect(r.text).toContain("My name is Ahmed from Lahore.");
		expect(r.text).toContain("CV for Rs 1500.");
		expect(r.found).toEqual({ cnic: 1, phone: 1, EMAIL: 1, CREDIT_CARD: 1, IBAN: 1 });
	});

	it("scrubCustomerText leaves clean text as it is", async () => {
		const text = "Mujhe ek CV chahiye, Urdu aur English dono mein. شکریہ";
		expect(await scrubCustomerText(text)).toEqual({ text, found: {} });
	});
});
