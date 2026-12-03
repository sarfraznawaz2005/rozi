/// <reference types="vite/client" />
import type { RoziApi } from "../../preload";

declare global {
	interface Window {
		rozi: RoziApi;
	}
}
