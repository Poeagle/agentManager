import {defineConfig} from '@playwright/test';
import {e2eUiServer} from './scripts/e2e-web-servers';
export default defineConfig({testDir:'./e2e',testMatch:'usage-periods.spec.ts',outputDir:'test-results/usage',workers:1,retries:0,reporter:'list',use:{baseURL:'http://127.0.0.1:43211'},webServer:e2eUiServer(43211)});
