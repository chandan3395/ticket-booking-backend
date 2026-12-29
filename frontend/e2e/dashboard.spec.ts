import {test,expect} from '@playwright/test';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
const require=createRequire(new URL('../../backend/package.json',import.meta.url)),runs:string[]=[],scenarios:string[]=[];
test.afterAll(async()=>{
  require('dotenv').config({path:fileURLToPath(new URL('../../.env.test',import.meta.url)),override:true,quiet:true});process.env.NODE_ENV='test';process.env.APP_PROFILE='test';
  await require('./tests/support/simulationCleanup').cleanup(runs,scenarios);await require('./src/db').end();
});
test('real browser: sign in, configure, run, investigate, verify and navigate',async({page})=>{
  const failures:string[]=[];page.on('pageerror',error=>failures.push(error.message));
  page.on('response',async response=>{if(response.request().method()!=='POST'||!response.ok())return;
    if(response.url().endsWith('/simulation/scenarios'))scenarios.push((await response.json()).scenario.id);
    if(response.url().endsWith('/simulation/runs'))runs.push((await response.json()).run.id);
  });
  await page.goto('/');await page.getByLabel('Operator password').fill('frontend-test-operator-password');await page.getByRole('button',{name:'Sign in to SeatLab'}).click();
  await expect(page.getByRole('heading',{name:'Simulation workspace'})).toBeVisible();
  await page.screenshot({path:'test-results/dashboard.png',fullPage:true});
  await page.getByRole('link',{name:'New scenario',exact:true}).click();await page.getByLabel('Scenario name',{exact:true}).fill('Browser integration experiment');
  await page.getByLabel('Description',{exact:true}).fill('Actual PostgreSQL-backed browser acceptance test.');
  await page.getByLabel('Seat count',{exact:false}).fill('2');await page.getByLabel('Virtual users',{exact:false}).fill('4');await page.getByLabel('Maximum concurrent HTTP requests',{exact:true}).fill('2');
  await page.screenshot({path:'test-results/scenario.png',fullPage:true});
  await page.getByRole('button',{name:'Start simulation',exact:true}).click();await expect(page).toHaveURL(/#\/live\//);
  await expect(page.getByRole('heading',{name:'Browser integration experiment'})).toBeVisible();
  await expect(page.getByLabel('S1 BOOKED')).toBeVisible();await expect(page.getByLabel('S2 BOOKED')).toBeVisible();
  await expect(page.locator('.connection-bar')).toContainText('Connected');
  await expect(page.locator('.page-title .badge')).toHaveText('COMPLETED');
  await page.getByRole('button',{name:'Trace ↗'}).first().click();await expect(page.getByRole('dialog')).toBeVisible();await expect(page.getByRole('dialog')).toContainText('/hold');await page.getByRole('button',{name:'Close user trace'}).click();
  await page.evaluate(()=>window.scrollTo(0,0));await page.screenshot({path:'test-results/live.png',fullPage:true});
  await page.getByRole('link',{name:'Results',exact:false}).filter({hasNotText:'analysis'}).first().click();
  await page.getByRole('button',{name:'Run verification',exact:true}).click();await expect(page.locator('.verdict-strip')).toContainText('VERIFIED');
  await expect(page.getByText('2 confirmed bookings',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Run verification',exact:true}).click();await expect(page.locator('.report-tabs>button')).toHaveCount(2);
  await page.screenshot({path:'test-results/results.png',fullPage:true});
  await page.getByRole('link',{name:'Run history',exact:true}).click();await expect(page.getByRole('link',{name:'Browser integration experiment',exact:true})).toBeVisible();
  await page.getByRole('link',{name:'Environment',exact:true}).click();await expect(page.getByRole('heading',{name:'Environment settings'})).toBeVisible();await expect(page.getByText('CONNECTED',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Toggle color theme'}).click();await expect(page.locator('html')).toHaveAttribute('data-theme','dark');
  await page.setViewportSize({width:390,height:844});await expect(page.getByRole('heading',{name:'Environment settings'})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await page.getByRole('link',{name:'Dashboard',exact:true}).click();await expect(page.getByRole('heading',{name:'Simulation workspace'})).toBeVisible();
  expect(failures).toEqual([]);
});
test('real browser: save, load, clone, stop and re-run a saved scenario',async({page})=>{
  page.on('response',async response=>{if(response.request().method()!=='POST'||!response.ok())return;
    if(response.url().endsWith('/simulation/scenarios'))scenarios.push((await response.json()).scenario.id);
    if(response.url().endsWith('/simulation/runs'))runs.push((await response.json()).run.id);
  });
  await page.goto('/');await page.getByLabel('Operator password').fill('frontend-test-operator-password');await page.getByRole('button',{name:'Sign in to SeatLab'}).click();
  await page.getByRole('link',{name:'New scenario',exact:true}).click();await page.getByLabel('Scenario name',{exact:true}).fill('Browser stop experiment');
  await page.getByLabel('Seat count',{exact:false}).fill('3');await page.getByLabel('Virtual users',{exact:false}).fill('3');
  await page.getByLabel('Arrival pattern').selectOption('staggered');await page.getByLabel('Arrival interval (ms)').fill('10000');
  await page.getByRole('button',{name:'Save scenario',exact:true}).click();await expect(page.getByText('Saved to the scenario library.')).toBeVisible();
  await page.getByRole('button',{name:/Browser stop experiment Contention/}).click();await expect(page).toHaveURL(/load=/);
  await page.getByRole('button',{name:'Clone as new scenario'}).click();await expect(page.getByLabel('Scenario name',{exact:true})).toHaveValue('Browser stop experiment (copy)');
  await page.getByRole('button',{name:'Start simulation',exact:true}).click();await expect(page.getByLabel('S1 BOOKED')).toBeVisible();
  page.once('dialog',dialog=>dialog.accept());await page.getByRole('button',{name:'Stop run'}).click();await expect(page.locator('.page-title .badge')).toHaveText('STOPPED');
  await page.getByRole('link',{name:'Results',exact:false}).filter({hasNotText:'analysis'}).first().click();
  await page.getByRole('button',{name:'Run verification',exact:true}).click();await expect(page.locator('.verdict-strip')).toContainText('INCONCLUSIVE');
  await page.getByRole('link',{name:'Dashboard',exact:true}).click();await expect(page.getByText('Execution evidence is complete',{exact:true})).toBeVisible();
  await page.getByRole('link',{name:'Run history',exact:true}).click();
  const prior=page.locator('tbody tr').filter({hasText:'Browser integration experiment'}).first();
  await prior.getByRole('button',{name:'Re-run'}).click();await expect(page).toHaveURL(/#\/live\//);await expect(page.locator('.page-title .badge')).toHaveText('COMPLETED');
  await page.getByRole('button',{name:'Sign out',exact:true}).click();await expect(page.getByRole('heading',{name:'Open your workspace'})).toBeVisible();
});

test('real browser: configure delayed duplicate webhook retries and inspect persisted experiment results',async({page})=>{
  page.on('response',async response=>{if(response.request().method()!=='POST'||!response.ok())return;
    if(response.url().endsWith('/simulation/scenarios'))scenarios.push((await response.json()).scenario.id);
    if(response.url().endsWith('/simulation/runs'))runs.push((await response.json()).run.id);
  });
  await page.goto('/');await page.getByLabel('Operator password').fill('frontend-test-operator-password');await page.getByRole('button',{name:'Sign in to SeatLab'}).click();
  await page.getByRole('link',{name:'New scenario',exact:true}).click();await page.getByLabel('Scenario name',{exact:true}).fill('Browser payment faults');
  await page.getByLabel('Seat count',{exact:false}).fill('1');await page.getByLabel('Virtual users',{exact:false}).fill('1');
  await page.getByLabel('Enable advanced payment experiments').check();
  await page.getByLabel('Additional duplicate deliveries').fill('1');await page.getByLabel('Temporary failures before success').fill('1');await page.getByLabel('Maximum webhook retries').fill('1');
  await page.getByLabel('Payment outcome delivery delay (ms)').fill('100');
  await page.getByRole('button',{name:'Start simulation',exact:true}).click();await expect(page).toHaveURL(/#\/live\//);
  await expect(page.locator('.page-title .badge')).toHaveText('COMPLETED');await expect(page.getByLabel('S1 BOOKED')).toBeVisible();
  await page.getByLabel('Event type filter').selectOption('Experiments');await expect(page.getByText('WEBHOOK RETRY SCHEDULED',{exact:true}).first()).toBeVisible();
  await page.getByRole('link',{name:'Results',exact:false}).filter({hasNotText:'analysis'}).first().click();await page.getByRole('button',{name:'Run verification',exact:true}).click();
  await expect(page.locator('.verdict-strip')).toContainText('VERIFIED');await expect(page.getByRole('heading',{name:'Payment experiments',exact:true})).toBeVisible();
  await expect(page.getByText('duplicate acknowledgements',{exact:true})).toBeVisible();
});

test('real browser: select runs, compare charts, preview and download JSON HTML PDF',async({page})=>{
  await page.goto('/');await page.getByLabel('Operator password').fill('frontend-test-operator-password');await page.getByRole('button',{name:'Sign in to SeatLab'}).click();
  await page.getByRole('link',{name:'Run history',exact:true}).click();await page.getByLabel('Run status filter').selectOption('COMPLETED');
  await page.getByRole('checkbox').nth(0).check();await page.getByRole('checkbox').nth(1).check();await page.getByRole('button',{name:/Compare selected/}).click();
  await expect(page.getByRole('heading',{name:'Compare runs',exact:true})).toBeVisible();await expect(page.getByRole('img',{name:/Request latency/})).toBeVisible();await expect(page.getByRole('heading',{name:'Configuration differences',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Create report preview'}).click();await page.getByRole('link',{name:'Open saved report'}).click();await expect(page.getByRole('heading',{name:'Saved report',exact:true})).toBeVisible();
  for(const format of ['JSON','HTML','PDF']){
    const download=page.waitForEvent('download');await page.getByRole('button',{name:`Export ${format}`}).click();const file=await download;expect(file.suggestedFilename()).toMatch(new RegExp(`\\.${format.toLowerCase()}$`));expect(await file.failure()).toBeNull();
  }
  await page.screenshot({path:'test-results/comparison.png',fullPage:true});
  await page.setViewportSize({width:390,height:844});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await page.context().clearCookies();
  await page.getByRole('button',{name:'Export JSON'}).click();
  await expect(page.getByRole('heading',{name:'Open your workspace'})).toBeVisible();
});
