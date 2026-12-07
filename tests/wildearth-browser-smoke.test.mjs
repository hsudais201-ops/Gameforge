import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const require = createRequire(import.meta.url);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const htmlPath = join(root, 'wildearth3d.html');
const threeBundle = join(dirname(require.resolve('three')), 'three.min.js');
const threeCdn = 'https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js';

test('browser gameplay smoke: create, craft, persist workbench, save, return, reload, and resume a world', {
  timeout: 180_000
}, async () => {
  const html = await readFile(htmlPath);
  let server;
  let browser;
  let context;

  try {
    server = createServer((request, response) => {
      const pathname = new URL(request.url || '/', 'http://127.0.0.1').pathname;
      if (pathname !== '/wildearth3d.html') {
        response.writeHead(404);
        response.end('Not found');
        return;
      }
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store'
      });
      response.end(html);
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });

    const address = server.address();
    assert.ok(address && typeof address === 'object' && address.port, 'static test server must start');

    browser = await chromium.launch({
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--use-gl=angle',
        '--use-angle=swiftshader',
        '--enable-webgl',
        '--ignore-gpu-blocklist',
        '--enable-unsafe-swiftshader',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding'
      ]
    });

    context = await browser.newContext({
      viewport: { width: 1024, height: 640 },
      deviceScaleFactor: 1
    });
    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'deviceMemory', { configurable: true, value: 4 });
      Object.defineProperty(navigator, 'hardwareConcurrency', { configurable: true, value: 4 });
    });

    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    page.setDefaultNavigationTimeout(60_000);
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.stack || error.message));
    await page.route(threeCdn, route => route.fulfill({
      path: threeBundle,
      contentType: 'application/javascript'
    }));

    const url = 'http://127.0.0.1:' + address.port + '/wildearth3d.html#craft';
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    console.log('[browser smoke] document loaded');
    await page.locator('#mainMenu').waitFor({ state: 'visible' });
    await page.waitForFunction(() =>
      document.getElementById('worldSeedInfo')?.textContent.includes('World seed:')
    );

    const assertHealthy = async stage => {
      const errorPanel = page.locator('#err');
      const display = await errorPanel.evaluate(element => getComputedStyle(element).display);
      assert.equal(display, 'none', stage + ': runtime error panel was shown: ' + await errorPanel.textContent());
      assert.deepEqual(pageErrors, [], stage + ': uncaught browser errors');
    };
    await assertHealthy('initial menu');
    console.log('[browser smoke] menu and WebGL ready');

    const webglVersion = await page.locator('#c').evaluate(canvas => {
      const gl = canvas.getContext('webgl2') || canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
      return gl ? gl.getParameter(gl.VERSION) : null;
    });
    assert.ok(webglVersion, 'the game renderer must acquire a WebGL context');

    await page.locator('#createWorldToggle').click();
    await page.locator('#createWorldForm').waitFor({ state: 'visible' });
    await page.locator('#newWorldName').fill('Browser QA Frontier');
    await page.locator('#newWorldSeed').fill('424242');
    const createNavigation = page.waitForEvent('framenavigated', {
      predicate: frame => frame === page.mainFrame(),
      timeout: 60_000
    });
    await page.locator('#createWorld').click({ noWaitAfter: true });
    await createNavigation;

    await page.locator('#mainMenu').waitFor({ state: 'visible', timeout: 60_000 });
    await page.waitForFunction(() =>
      document.getElementById('worldSeedInfo')?.textContent.includes('World seed: 424242'),
    null, { timeout: 60_000 });
    const worldId = await page.locator('#worldSelect').inputValue();
    assert.ok(worldId.startsWith('world-'), 'created world must have a stable id');
    assert.equal(
      await page.locator('#worldSelect option:checked').textContent(),
      'Browser QA Frontier'
    );
    const worldRecord = await page.evaluate(id => {
      const worlds = JSON.parse(localStorage.getItem('mfwilds3d_world_list_v1') || '[]');
      return worlds.find(world => world.id === id);
    }, worldId);
    assert.equal(worldRecord?.seed, 424242, 'created world seed must persist in the world list');
    await assertHealthy('created world menu');
    console.log('[browser smoke] seeded world created');

    await page.locator('#playSelected').click();
    await page.locator('#mainMenu').waitFor({ state: 'hidden' });
    console.log('[browser smoke] gameplay entered');
    await page.waitForTimeout(180);
    const startPosition = await page.evaluate(() => ({ x:window.__dbg.P.x, z:window.__dbg.P.z }));
    await page.keyboard.down('w');
    await page.waitForFunction(() => window.__dbg?.P && window.__dbg.P.speed > 0.08,
      null, { polling: 100, timeout: 15_000 });
    const earlyState = await page.evaluate(() => ({ speed:window.__dbg.P.speed, key:window.__dbg.getKeys().KeyW, menuOpen:window.__dbg.isMenuOpen(), vx:window.__dbg.motion.x, vz:window.__dbg.motion.z, keyBindings:window.__dbg.getKeyBindings() }));
    await page.waitForFunction(({ start, initialSpeed }) => {
      const debug = window.__dbg;
      if (!debug?.P) return false;
      const distance = Math.hypot(debug.P.x-start.x,debug.P.z-start.z);
      return distance > 0.75 && debug.P.speed > initialSpeed + 0.12;
    }, { start:startPosition, initialSpeed:earlyState.speed }, { polling:100, timeout:20_000 });
    const fullMotion = await page.evaluate(() => ({ x:window.__dbg.P.x, z:window.__dbg.P.z, speed:window.__dbg.P.speed }));
    const movedDistance = Math.hypot(fullMotion.x-startPosition.x,fullMotion.z-startPosition.z);
    assert.ok(movedDistance>0.75,'keyboard movement must move the player in the real browser: '+JSON.stringify({startPosition,earlyState,fullMotion,movedDistance}));
    assert.ok(fullMotion.speed>earlyState.speed+0.12,'player speed should build through acceleration rather than jump instantly');
    await page.keyboard.up('w');
    await page.waitForFunction(() => {
      const debug = window.__dbg;
      return !!debug?.P && !!debug.motion && debug.P.speed<0.03&&Math.hypot(debug.motion.x,debug.motion.z)<0.05;
    }, null, { polling:100, timeout:20_000 });
    const settledMotion = await page.evaluate(() => ({ speed:window.__dbg.P.speed, vx:window.__dbg.motion.x, vz:window.__dbg.motion.z }));
    assert.ok(settledMotion.speed<0.03&&Math.hypot(settledMotion.vx,settledMotion.vz)<0.05,'released movement must settle to rest');
    console.log('[browser smoke] movement validated');

    const dryStart = await page.evaluate(position => {
      const debug = window.__dbg;
      const safe = debug.findDryGroundPosition(position.x,position.z);
      if(!safe)return null;
      debug.P.x=safe.x;debug.P.z=safe.z;debug.P.y=safe.y;
      debug.motion.x=0;debug.motion.z=0;debug.resetVertical();
      return safe;
    }, startPosition);
    assert.ok(dryStart,'browser jump test must find a verified non-submerged terrain position');
    await page.waitForFunction(() => window.__dbg?.vertical?.grounded &&
      !window.__dbg.P.swimming && window.__dbg.getVerticalMode()==='grounded',
      null, { polling:50, timeout:10_000 });
    const groundedStart = await page.evaluate(() => ({
      x:window.__dbg.P.x,z:window.__dbg.P.z,y:window.__dbg.P.y,
      swimming:window.__dbg.P.swimming,grounded:window.__dbg.vertical.grounded,
      mode:window.__dbg.getVerticalMode()
    }));
    assert.equal(groundedStart.swimming,false,'selected jump position must remain out of deep water');
    assert.equal(groundedStart.grounded,true,'player must be grounded before jumping');
    await page.keyboard.press('j');
    await page.waitForFunction(() => window.__dbg?.vertical?.height > 0.45 &&
      window.__dbg.getVerticalMode() === 'jump', null, { polling:50, timeout:8_000 });
    const jumpPeak = await page.evaluate(() => ({
      height:window.__dbg.vertical.height,stamina:window.__dbg.P.stamina,mode:window.__dbg.getVerticalMode()
    }));
    assert.ok(jumpPeak.height>0.45&&jumpPeak.height<3.2,'jump should produce bounded airborne height');
    assert.ok(jumpPeak.stamina<100,'jump should consume stamina');
    await page.waitForFunction(() => window.__dbg?.getVerticalMode() === 'fall' &&
      window.__dbg.vertical.height > 0.25 && !window.__dbg.P.swimming,
    null, { polling:50, timeout:12_000 });
    const falling = await page.evaluate(() => ({
      height:window.__dbg.vertical.height,velocity:window.__dbg.vertical.velocity,
      grounded:window.__dbg.vertical.grounded,swimming:window.__dbg.P.swimming,
      mode:window.__dbg.getVerticalMode()
    }));
    assert.equal(falling.grounded,false,'fall animation must occur while airborne');
    assert.equal(falling.swimming,false,'dry-land jump must not enter swimming');
    assert.ok(falling.height>0.25&&falling.velocity<=0&&falling.mode==='fall');
    await assertHealthy('jump and fall');
    console.log('[browser smoke] jump and fall validated');

    const animationStates = await page.evaluate(() => {
      const debug = window.__dbg;
      if (!debug?.player || !debug.animPlayer || !debug.playerAnimState) return null;
      const p = debug.P, state = debug.playerAnimState;
      const saved = {
        speed:p.speed, sprinting:p.sprinting, swimming:p.swimming,
        swing:p.swing, dodge:p.dodge, walk:p.walk,
        hitTimer:state.hitTimer, deathBlend:state.deathBlend
      };
      const tick = count => { for (let i=0;i<count;i++) debug.animPlayer(1/60); };
      try {
        p.speed=0.7;p.sprinting=false;p.swimming=false;p.swing=0;p.dodge=0;state.hitTimer=0;state.deathBlend=0;tick(8);
        const walk=state.mode;
        p.speed=1.6;p.sprinting=true;tick(8);
        const sprint=state.mode;
        p.speed=0.45;p.sprinting=false;p.swimming=true;tick(8);
        const swim=state.mode;
        p.swimming=false;p.speed=0.7;p.swing=0.3;tick(8);
        const gather=state.mode;
        p.swing=0;p.dodge=0.17;tick(8);
        const dodge=state.mode;
        p.dodge=0;state.hitTimer=0.14;tick(3);
        const hit=state.mode;
        return {walk,sprint,swim,gather,dodge,hit};
      } finally {
        p.speed=saved.speed;p.sprinting=saved.sprinting;p.swimming=saved.swimming;
        p.swing=saved.swing;p.dodge=saved.dodge;p.walk=saved.walk;
        state.hitTimer=saved.hitTimer;state.deathBlend=saved.deathBlend;
        debug.animPlayer(0.05);
      }
    });
    assert.deepEqual(animationStates,{walk:'walk',sprint:'sprint',swim:'swim',gather:'gather',dodge:'dodge',hit:'hit'},
      'the live player rig should transition through each implemented animation state');
    console.log('[browser smoke] player animation states validated');

    const cameraCollision = await page.evaluate(() => {
      const debug = window.__dbg;
      const cam = debug.cam;
      const original = { yaw:cam.yaw, pitch:cam.pitch, dist:cam.dist, currentDist:cam.currentDist };
      const blocker = { type:'tree', kind:'pine', x:debug.P.x, z:debug.P.z+4, y:debug.P.y, rad:1.2, s:1, dead:0 };
      debug.resources.push(blocker);
      try {
        cam.yaw=0;cam.pitch=0.45;cam.dist=12;cam.currentDist=12;
        debug.updateCamera(0.05);
        return debug.getCameraState();
      } finally {
        debug.resources.pop();
        Object.assign(cam,original);
        debug.updateCamera(0.05);
      }
    });
    assert.ok(cameraCollision.distance<6,'the real browser camera must retract before a tree canopy: '+JSON.stringify(cameraCollision));
    assert.ok(cameraCollision.y>=cameraCollision.groundY+0.7,'the real browser camera must stay above sampled terrain: '+JSON.stringify(cameraCollision));
    console.log('[browser smoke] camera collision validated');
    await page.waitForFunction(() => document.getElementById('bBag')?.getBoundingClientRect().width > 0, null, { timeout: 10000 });
    await page.locator('#bBag').click({ timeout: 10000 });
    await page.locator('#bag').waitFor({ state: 'visible', timeout: 10000 });
    console.log('[browser smoke] inventory responsive after camera sweep');
    console.log('[browser smoke] selecting first inventory slot');
    await page.locator('#bagHotbar [data-slot="0"]').click({ timeout: 10000 });
    console.log('[browser smoke] first inventory slot selected');
    const selectedMaterialClass = await page.locator('#bagHotbar [data-slot="0"]').getAttribute('class');
    assert.ok((selectedMaterialClass || '').split(' ').includes('mv'), 'select the material while the inventory tab is visible');
    const craftingTab = page.locator('[data-bag-tab="crafting"]');
    await craftingTab.scrollIntoViewIfNeeded();
    await craftingTab.click({ timeout: 10000 });
    console.log('[browser smoke] crafting tab opened');
    await page.locator('#benchGrid [data-benchcell="0"]').click({ timeout: 10000 });
    console.log('[browser smoke] workbench cell selected');
    await page.locator('#craftList [data-craft="ball"]').click({ timeout: 10000 });
    console.log('[browser smoke] capture ball recipe selected');
    await page.locator('#craftAmount').fill('2', { timeout: 10000 });
    await page.locator('#craftSelected').click({ timeout: 10000 });
    console.log('[browser smoke] crafting action completed');
    const craftedState = await page.evaluate(id => {
      const save = JSON.parse(localStorage.getItem('mfwilds3d_world_' + id));
      const count = itemId => (save.slots || []).reduce((total, item) => total + (item && item.id === itemId ? item.n : 0), 0);
      return {save, wood: count('wood'), stone: count('stone'), fiber: count('fiber'), balls: count('ball')};
    }, worldId);
    assert.deepEqual(craftedState.save.benchCells?.[0], {id:'wood',n:1}, 'manual workbench materials must save immediately');
    assert.equal(craftedState.wood, 42, 'crafting must deduct the exact wood cost after the workbench reservation');
    assert.equal(craftedState.stone, 38, 'crafting must deduct the exact stone cost');
    assert.equal(craftedState.fiber, 30, 'crafting must deduct the exact fiber cost');
    assert.equal(craftedState.balls, 9, 'crafting must add the exact output quantity');
    assert.equal(craftedState.save.craftedCount, 4, 'crafted output items must advance progression exactly once');
    await page.locator('#bagClose').click();
    await assertHealthy('inventory crafting and workbench persistence');

    await page.locator('#settingsBtn').click();
    await page.locator('#settingsPanel').waitFor({ state: 'visible' });
    await page.locator('#qualitySelect').selectOption('1');
    await page.locator('#renderDistanceSlider').evaluate(element => {
      element.value = '70';
      element.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.locator('#difficultySelect').selectOption('hard');
    await page.locator('#gameLanguage').selectOption('ur');
    await page.locator('#uiSizeSelect').selectOption('large');
    await page.locator('#contrastToggle').check();
    await page.locator('#notificationDuration').evaluate(element => {
      element.value = '4.5';
      element.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.locator('#joyDeadzone').evaluate(element => {
      element.value = '25';
      element.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.locator('#cameraSensitivity').evaluate(element => {
      element.value = '150';
      element.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.locator('#invertCamera').check();
    await page.locator('#subtitlesToggle').uncheck();
    await page.locator('#captionLanguage').selectOption('ur');
    await page.locator('#settingsClose').click();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#mainMenu').waitFor({ state: 'visible' });
    await page.locator('#playSelected').click();
    await page.locator('#mainMenu').waitFor({ state: 'hidden' });
    await page.locator('#settingsBtn').click();
    await page.locator('#settingsPanel').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#qualitySelect').inputValue(), '1');
    assert.equal(await page.locator('#renderDistanceSlider').inputValue(), '70');
    assert.equal(await page.locator('#difficultySelect').inputValue(), 'hard');
    assert.equal(await page.locator('#gameLanguage').inputValue(), 'ur');
    assert.equal(await page.locator('#uiSizeSelect').inputValue(), 'large');
    assert.equal(await page.locator('#contrastToggle').isChecked(), true);
    assert.equal(await page.locator('#notificationDuration').inputValue(), '4.5');
    assert.equal(await page.locator('#joyDeadzone').inputValue(), '25');
    assert.equal(await page.locator('#cameraSensitivity').inputValue(), '150');
    assert.equal(await page.locator('#invertCamera').isChecked(), true);
    assert.equal(await page.locator('#subtitlesToggle').isChecked(), false);
    assert.equal(await page.locator('#captionLanguage').inputValue(), 'ur');
    await page.locator('#qualitySelect').selectOption('0');
    await page.locator('#renderDistanceSlider').evaluate(element => {
      element.value = '85';
      element.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.locator('#difficultySelect').selectOption('normal');
    await page.locator('#gameLanguage').selectOption('en');
    await page.locator('#uiSizeSelect').selectOption('normal');
    await page.locator('#contrastToggle').uncheck();
    await page.locator('#notificationDuration').evaluate(element => {
      element.value = '3.5';
      element.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.locator('#joyDeadzone').evaluate(element => {
      element.value = '10';
      element.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.locator('#cameraSensitivity').evaluate(element => {
      element.value = '100';
      element.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.locator('#invertCamera').uncheck();
    await page.locator('#subtitlesToggle').check();
    await page.locator('#captionLanguage').selectOption('en');
    await page.locator('#settingsClose').click();
    await assertHealthy('settings reload');

    await page.locator('#pauseToggle').waitFor({ state: 'visible' });
    await page.locator('#pauseToggle').click();
    await page.locator('#pausePanel').waitFor({ state: 'visible' });
    await page.waitForFunction(() =>
      document.getElementById('pauseStatus')?.textContent.includes('saved')
    );

    const baseline = await page.evaluate(id => {
      const raw = localStorage.getItem('mfwilds3d_world_' + id);
      return raw ? JSON.parse(raw) : null;
    }, worldId);
    assert.equal(baseline?.version, 6, 'new world must use the supported save version');
    assert.deepEqual(baseline?.benchCells?.[0], {id:'wood',n:1}, 'manual workbench contents must remain in the version 6 save');
    assert.equal(baseline?.worldSeed, 424242, 'save must retain the selected world seed');
    assert.ok(Number.isFinite(baseline?.P?.x) && Number.isFinite(baseline?.P?.z), 'save must contain finite player coordinates');

    await page.locator('#pauseSave').click();
    await page.waitForFunction(() =>
      document.getElementById('pauseStatus')?.textContent.includes('saved successfully')
    );
    const saved = await page.evaluate(id => JSON.parse(localStorage.getItem('mfwilds3d_world_' + id)), worldId);
    assert.equal(saved?.version, 6, 'manual save must keep the supported save version');
    assert.deepEqual(saved?.benchCells?.[0], {id:'wood',n:1}, 'manual save must preserve the workbench contents');
    assert.equal(saved?.worldSeed, 424242, 'manual save must retain the selected world seed');
    assert.ok(Number.isFinite(saved?.P?.x) && Number.isFinite(saved?.P?.z), 'manual save must contain finite player coordinates');

    await page.locator('#pauseMainMenu').click();
    await page.locator('#mainMenu').waitFor({ state: 'visible' });
    await assertHealthy('return to main menu');

    await page.evaluate(id => {
      const key = 'mfwilds3d_world_' + id;
      const valid = localStorage.getItem(key);
      if (!valid) throw new Error('expected a valid world save before corruption recovery test');
      localStorage.setItem(key + '_backup', valid);
      const corrupted = JSON.parse(valid);
      corrupted.questCompletedIds = ['unknown_quest'];
      localStorage.setItem(key, JSON.stringify(corrupted));
    }, worldId);

    await page.reload({ waitUntil: 'commit', timeout: 60_000 });
    await page.locator('#mainMenu').waitFor({ state: 'visible', timeout: 60_000 });
    await page.waitForFunction(id =>
      document.getElementById('worldSelect')?.value === id &&
      document.getElementById('worldSeedInfo')?.textContent.includes('World seed: 424242'),
    worldId, { timeout: 60_000 });
    await page.locator('#playSelected').click();
    await page.locator('#mainMenu').waitFor({ state: 'hidden' });
    await page.locator('#pauseToggle').click();
    await page.locator('#pausePanel').waitFor({ state: 'visible' });

    const reloaded = await page.evaluate(id => JSON.parse(localStorage.getItem('mfwilds3d_world_' + id)), worldId);
    assert.equal(reloaded?.version, 6);
    assert.deepEqual(reloaded?.benchCells?.[0], {id:'wood',n:1}, 'backup recovery must restore the manual workbench contents');
    assert.equal(reloaded?.worldSeed, 424242);
    assert.deepEqual(reloaded.questCompletedIds || [], saved.questCompletedIds || [], 'an unknown quest ID must be rejected and the validated backup restored');
    assert.ok(Math.abs(reloaded.P.x - saved.P.x) < 1, 'player X position must survive return and reload');
    assert.ok(Math.abs(reloaded.P.z - saved.P.z) < 1, 'player Z position must survive return and reload');
    await assertHealthy('resumed saved world');

    await page.evaluate(() => {
      window.dispatchEvent(new ErrorEvent('error', { message: 'QA recoverable runtime fault' }));
    });
    await page.waitForFunction(() => {
      const notice = document.getElementById('runtimeNotice');
      return notice && !notice.hidden && notice.textContent.includes('QA recoverable runtime fault');
    });
    assert.equal(await page.locator('#err').evaluate(element => getComputedStyle(element).display), 'none',
      'recoverable JavaScript faults must not replace the game with the fatal panel');

    await page.evaluate(() => {
      const event = new Event('unhandledrejection');
      Object.defineProperty(event, 'reason', { value: new Error('QA background task rejection') });
      window.dispatchEvent(event);
    });
    await page.waitForFunction(() =>
      document.getElementById('runtimeNotice')?.textContent.includes('QA background task rejection')
    );
    await assertHealthy('recoverable runtime diagnostics');
  } finally {
    if (context) await context.close();
    if (browser) await browser.close();
    if (server) await new Promise(resolve => server.close(resolve));
  }
});
