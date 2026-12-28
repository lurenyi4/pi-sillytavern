import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
	testDir: "./e2e/specs",
	fullyParallel: true,
	forbidOnly: !!process.env.CI,
	retries: process.env.CI ? 1 : 0,
	workers: process.env.CI ? 2 : undefined,
	timeout: 30_000,
	expect: {
		timeout: 10_000,
	},
	reporter: [["list"], ["html", { open: "never", outputFolder: "playwright-report" }]],
	outputDir: "test-results",
	use: {
		headless: true,
		trace: "on-first-retry",
		screenshot: "only-on-failure",
		video: "off",
	},
	projects: [
		{
			name: "chromium",
			use: {
				...devices["Desktop Chrome"],
				viewport: { width: 1280, height: 800 },
				...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
					? { launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } }
					: {}),
			},
		},
	],
});
