/**
 * @jest-environment jsdom
 */

const { loadPopup } = require('./helpers');

const clickRun = () => document.getElementById('runScriptButton').click();
const $ = id => document.getElementById(id);
const isShown = el => el.style.display !== 'none' && el.style.display !== '';

describe('Popup', () => {
    beforeEach(() => jest.clearAllMocks());

    test('shows Ready when nothing has run yet', () => {
        loadPopup();

        expect($('status').textContent).toBe('Ready');
        expect(isShown($('progressContainer'))).toBe(false);
    });

    test('footer shows the manifest version', () => {
        loadPopup();

        expect($('footerText').textContent).toBe('v1.2.3.4 | by fkm');
    });

    test('injects the automation script into the active tab', () => {
        loadPopup();

        clickRun();

        expect(chrome.scripting.executeScript).toHaveBeenCalledWith({
            target: { tabId: 7 },
            files: ['injected-script.js']
        });
    });

    test.each([
        ['a non-Chase site', 'https://example.com/'],
        ['plain HTTP Chase', 'http://secure.chase.com/web/auth/dashboard'],
        ['a look-alike host', 'https://secure.chase.com.evil.example/'],
        ['a host ending in chase.com', 'https://notchase.com/'],
        ['a tab with no URL', undefined]
    ])('refuses to inject into %s', (_label, tabUrl) => {
        loadPopup({}, { tabUrl });

        clickRun();

        expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
        expect($('status').textContent).toBe('Open your Chase Offers page first.');
    });

    test('shows an injection failure', async () => {
        loadPopup();
        chrome.scripting.executeScript.mockRejectedValue(new Error('Cannot access this page'));

        clickRun();
        await Promise.resolve();
        await Promise.resolve();

        expect($('status').textContent).toBe('Injection Error: Cannot access this page');
    });

    test('a second ADD OFFERS click warns and keeps the running copy paused state', () => {
        const listener = loadPopup({ chaseOfferStatus: { status: 'script_paused' } });

        listener({ status: 'already_running' });

        expect($('status').textContent).toBe('Automation is already running on this page.');
        expect($('pauseButton').textContent).toBe('Resume');
    });

    test('Pause and Resume send the matching action to the tab', () => {
        loadPopup();

        $('pauseButton').click();
        $('pauseButton').click();

        expect(chrome.tabs.sendMessage.mock.calls).toEqual([
            [7, { action: 'pause' }],
            [7, { action: 'resume' }]
        ]);
    });

    test('updates and clamps the progress bar from live messages', () => {
        const listener = loadPopup();

        listener({ status: 'script_started' });
        listener({ status: 'offer_clicked', message: 'Added offer 3', current: 3, total: 10 });
        expect(document.querySelector('.progress-text').textContent).toBe('3/10 offers (30%)');

        // Offers loaded mid-run (carousel pages) can push current past the initial count
        listener({ status: 'offer_clicked', message: 'Added offer 12', current: 12, total: 10 });
        expect(document.querySelector('.progress-fill').style.width).toBe('100%');
    });

    describe('reopening the popup mid-run', () => {
        const midRun = {
            chaseOfferStatus: { status: 'account_switched', message: 'Switched to account: B' },
            chaseOfferProgress: { current: 4, total: 9 }
        };
        // Let the async "is the run still live?" check finish
        const flush = () => new Promise(resolve => setTimeout(resolve, 0));

        test('shows the progress bar and Pause button with the saved progress', async () => {
            loadPopup(midRun, { runIsLive: true });
            await flush();

            expect($('status').textContent).toBe('Switched to account: B');
            expect(isShown($('progressContainer'))).toBe(true);
            expect(isShown($('pauseButton'))).toBe(true);
            expect(document.querySelector('.progress-text').textContent).toBe('4/9 offers (44%)');
        });

        test('a paused run resumes on the first click instead of pausing again', async () => {
            loadPopup({ chaseOfferStatus: { status: 'script_paused' } }, { runIsLive: true });
            await flush();

            expect($('pauseButton').textContent).toBe('Resume');
            $('pauseButton').click();

            expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(7, { action: 'resume' });
        });

        test('shows Ready when the run ended without finishing (tab reloaded)', async () => {
            loadPopup(midRun, { runIsLive: false });
            await flush();

            expect($('status').textContent).toBe('Ready');
            expect(isShown($('pauseButton'))).toBe(false);
        });

        test('shows Ready when the active tab is not Chase', async () => {
            loadPopup(midRun, { runIsLive: true, tabUrl: 'https://example.com/' });
            await flush();

            expect($('status').textContent).toBe('Ready');
        });
    });

    describe('completion summary', () => {
        const completed = {
            status: 'script_completed',
            stats: {
                totalOffersAdded: 3,
                accountsProcessed: 2,
                timeTaken: '1m 5s',
                breakdown: [
                    { account: 'Sapphire...1234', offers: 2, offerNames: ['Pandora', 'Redken'] },
                    {
                        account: '<img src=x onerror=alert(1)>',
                        offers: 1,
                        offerNames: ['Cole Haan']
                    }
                ]
            }
        };

        test('lists offers added per account and notifies once', () => {
            const listener = loadPopup();

            listener(completed);

            expect($('totalOffers').textContent).toBe('3');
            expect($('totalTime').textContent).toBe('1m 5s');
            expect($('statsBreakdown').textContent).toContain('Pandora, Redken');
            expect(chrome.notifications.create).toHaveBeenCalledTimes(1);
        });

        test('renders account names from the page as text, never as HTML', () => {
            const listener = loadPopup();

            listener(completed);

            expect($('statsBreakdown').querySelector('img')).toBeNull();
            expect($('statsBreakdown').textContent).toContain('<img src=x onerror=alert(1)>');
        });

        test('clears the previous breakdown before rendering a new one', () => {
            const listener = loadPopup();

            listener(completed);
            listener({ ...completed, stats: { ...completed.stats, breakdown: [] } });

            expect($('statsBreakdown').textContent).toBe('');
        });

        test('a completion restored from storage shows the summary without re-notifying', () => {
            loadPopup({ chaseOfferStatus: completed });

            expect(isShown($('statsContainer'))).toBe(true);
            expect(chrome.notifications.create).not.toHaveBeenCalled();
        });
    });
});
