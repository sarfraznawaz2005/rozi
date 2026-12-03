import { z } from "zod";
import { defineChannel, NoInput } from "./channels";

/** ISO 3166-1 alpha-2 codes. Names come from Intl.DisplayNames in the UI. */
export const COUNTRY_CODES = [
	"AD","AE","AF","AG","AI","AL","AM","AO","AQ","AR","AS","AT","AU","AW","AX","AZ","BA","BB","BD","BE","BF","BG","BH","BI","BJ","BL","BM","BN","BO","BQ","BR","BS","BT","BV","BW","BY","BZ",
	"CA","CC","CD","CF","CG","CH","CI","CK","CL","CM","CN","CO","CR","CU","CV","CW","CX","CY","CZ","DE","DJ","DK","DM","DO","DZ","EC","EE","EG","EH","ER","ES","ET","FI","FJ","FK","FM","FO","FR",
	"GA","GB","GD","GE","GF","GG","GH","GI","GL","GM","GN","GP","GQ","GR","GS","GT","GU","GW","GY","HK","HM","HN","HR","HT","HU","ID","IE","IL","IM","IN","IO","IQ","IR","IS","IT","JE","JM","JO","JP",
	"KE","KG","KH","KI","KM","KN","KP","KR","KW","KY","KZ","LA","LB","LC","LI","LK","LR","LS","LT","LU","LV","LY","MA","MC","MD","ME","MF","MG","MH","MK","ML","MM","MN","MO","MP","MQ","MR","MS","MT","MU","MV","MW","MX","MY","MZ",
	"NA","NC","NE","NF","NG","NI","NL","NO","NP","NR","NU","NZ","OM","PA","PE","PF","PG","PH","PK","PL","PM","PN","PR","PS","PT","PW","PY","QA","RE","RO","RS","RU","RW",
	"SA","SB","SC","SD","SE","SG","SH","SI","SJ","SK","SL","SM","SN","SO","SR","SS","ST","SV","SX","SY","SZ","TC","TD","TF","TG","TH","TJ","TK","TL","TM","TN","TO","TR","TT","TV","TW","TZ",
	"UA","UG","UM","US","UY","UZ","VA","VC","VE","VG","VI","VN","VU","WF","WS","YE","YT","ZA","ZM","ZW",
] as const;

export const Country = z.enum(COUNTRY_CODES);
export type Country = z.infer<typeof Country>;

export const PayoutMethods = z.object({
	localBank: z.boolean(),
	mobileWallet: z.boolean(),
	/** Off by default (PLAN section 3). It has a yearly low-activity fee. */
	payoneer: z.boolean(),
});
export type PayoutMethods = z.infer<typeof PayoutMethods>;

export const DEFAULT_PAYOUT: PayoutMethods = { localBank: true, mobileWallet: true, payoneer: false };
export const DEFAULT_AI_IMAGES = false;

/** What the wizard saves. Country is required: the schema has no empty value. */
export const SetupInput = z.object({
	country: Country,
	payout: PayoutMethods,
	aiImages: z.boolean(),
});
export type SetupInput = z.infer<typeof SetupInput>;

export const SetupState = z.object({
	country: Country.nullable(),
	payout: PayoutMethods,
	aiImages: z.boolean(),
	completedAt: z.string().nullable(),
	/** Country from the Windows region setting. A suggestion only; never saved unless the owner picks it. */
	osCountry: Country.nullable(),
});
export type SetupState = z.infer<typeof SetupState>;

export const setupChannels = {
	get: defineChannel("setup:get", NoInput, SetupState),
	save: defineChannel("setup:save", SetupInput, SetupState),
};
