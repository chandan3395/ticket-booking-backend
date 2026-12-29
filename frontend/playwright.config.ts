import {defineConfig} from '@playwright/test';
export default defineConfig({testDir:'./e2e',timeout:60000,workers:1,use:{baseURL:'http://127.0.0.1:3187',headless:true,viewport:{width:1440,height:1000},screenshot:'only-on-failure'},
  webServer:{command:'node ../backend/scripts/frontend-test-server.js',url:'http://127.0.0.1:3187/health',reuseExistingServer:false,timeout:30000},reporter:'list'});
