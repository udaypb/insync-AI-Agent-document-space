const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  page.on('console', msg => console.log('BROWSER CONSOLE:', msg.text()));
  
  try {
    console.log("Navigating to document editor...");
    await page.goto('http://localhost:3000/documents/1', { waitUntil: 'networkidle' });
    
    console.log("Triggering backend agent lease request...");
    const leaseRes = await fetch('http://127.0.0.1:4000/api/auth/lease', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'editor', agentId: 'test-agent' })
    });
    const leaseData = await leaseRes.json();
    console.log("Lease response:", leaseData);

    console.log("Waiting for UI modal to appear...");
    await page.waitForSelector('text=Agent Access Request', { timeout: 10000 });
    
    console.log("Clicking Approve...");
    await page.click('button:has-text("Approve")');
    
    console.log("Verifying modal disappeared...");
    await page.waitForSelector('text=Agent Access Request', { state: 'hidden', timeout: 5000 });
    
    console.log("E2E Test Passed Successfully!");
  } catch (err) {
    console.error("E2E Test Failed:", err);
    process.exit(1);
  } finally {
    await browser.close();
  }
})();
