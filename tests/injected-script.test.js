/**
 * @jest-environment jsdom
 */

const { setPageLocation, sentMessages } = require('./helpers');

/** Run the injected script file, as Chrome does when the popup injects it into the page. */
function runInjectedScript() {
    require('../injected-script.js')();
}

/**
 * A fake Chase Offers page shaped like the October 2026 markup: a "Recommended offers"
 * carousel that shows a page at a time, an offer grid, and an account picker. Clicking
 * an offer marks it added, like the real page. Records every offer click in `clicks`.
 * `redirectOnSwitch` mimics Chase bouncing to the dashboard overview after a switch.
 * Each account may carry `optionAttributes` to put on its picker option (e.g. an id).
 * `startAccount` is the card selected when the page loads.
 */
function buildChasePage({
    accounts,
    picker = 'sheet',
    redirectOnSwitch = false,
    startAccount = 0
}) {
    const clicks = [];
    const added = new Set(accounts.flatMap(a => a.grid.filter(o => o.added).map(o => o.name)));
    let accountIndex = startAccount;
    let carouselPage = 0;

    const pickerEl = document.createElement(picker === 'sheet' ? 'button' : 'div');
    pickerEl.setAttribute(
        'data-testid',
        picker === 'sheet' ? 'account-selector-trigger' : 'select-credit-card-account'
    );
    const offersArea = document.createElement('main');
    document.body.append(pickerEl, offersArea);

    const markAdded = (name, el) =>
        el.addEventListener('click', () => {
            clicks.push(name);
            added.add(name);
            render();
        });

    function render() {
        const account = accounts[accountIndex];
        pickerEl.textContent = account.name;
        offersArea.innerHTML = '';

        const pages = account.recommendedPages || [];
        if (pages.length) {
            const row = document.createElement('div');
            row.setAttribute('data-testid', 'carousel-featured-category-offer-tile-list-container');
            for (const name of pages[carouselPage]) {
                const tile = document.createElement('a');
                tile.setAttribute('role', 'button');
                tile.setAttribute('data-cy', 'offer');
                tile.id = `offer-${name}`;
                tile.innerHTML = `<span class="offerMerchantName">${name}</span>${
                    added.has(name) ? '' : '<div data-testid="offer-accent-add"><svg></svg></div>'
                }`;
                markAdded(name, tile);
                row.append(tile);
            }
            const next = document.createElement('button');
            next.setAttribute('data-testid', 'carouselRightChevron');
            next.disabled = carouselPage === pages.length - 1;
            next.addEventListener('click', () => {
                carouselPage++;
                render();
            });
            offersArea.append(row, next);
        }

        for (const { name } of account.grid) {
            const tile = document.createElement('a');
            tile.setAttribute('role', 'button');
            tile.setAttribute('data-cy', 'commerce-tile');
            tile.id = `FIGG:${name}`;
            const icon = added.has(name) ? 'commerce-tile-icon' : 'commerce-tile-button';
            tile.innerHTML = `<span class="titleTagVariant2Container">${name}</span><svg data-cy="${icon}"></svg>`;
            markAdded(name, tile);
            offersArea.append(tile);
        }
    }

    function selectAccount(i) {
        accountIndex = i;
        carouselPage = 0;
        document.getElementById('accountSelectorSheet')?.remove();
        document.getElementById('menu')?.remove();
        render();
        if (redirectOnSwitch) window.location.hash = '#/dashboard/overview';
    }

    pickerEl.addEventListener('click', () => {
        const open =
            document.getElementById('accountSelectorSheet') || document.getElementById('menu');
        if (open) return open.remove();

        const list = document.createElement('ul');
        if (picker === 'sheet') {
            const sheet = document.createElement('div');
            sheet.id = 'accountSelectorSheet';
            sheet.append(list);
            document.body.append(sheet);
        } else {
            list.id = 'menu';
            list.setAttribute('role', 'listbox');
            document.body.append(list);
        }
        accounts.forEach((account, i) => {
            const item = document.createElement('li');
            if (picker === 'sheet') {
                item.className = 'accountSelectorListItem';
                item.innerHTML = `<span class="accountSelectorListLabel">${account.name}</span>`;
            } else {
                item.setAttribute('role', 'option');
                item.textContent = account.name;
            }
            for (const [name, value] of Object.entries(account.optionAttributes || {})) {
                item.setAttribute(name, value);
            }
            item.addEventListener('click', () => selectAccount(i));
            list.append(item);
        });
    });

    render();
    return { clicks, render };
}

const twoCards = [
    {
        name: 'Sapphire...1234',
        recommendedPages: [['Pandora', 'Warby Parker'], ['Redken']],
        grid: [{ name: 'Pureology', added: true }, { name: 'Cole Haan' }]
    },
    {
        name: 'Freedom...5678',
        grid: [{ name: 'Blueland' }, { name: 'Logitech', added: true }]
    }
];

/**
 * Build the fake Chase page on a clean body and run the injected script on it.
 */
function startRun(pageOptions) {
    const page = buildChasePage(pageOptions);
    runInjectedScript();
    // The injected script registers its own pause/resume listener (none if a guard stops it)
    const scriptListener = chrome.runtime.onMessage.addListener.mock.calls.at(-1)?.[0];
    return { page, scriptListener };
}

describe('Injected automation script', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        jest.useFakeTimers();
        // jsdom has no layout: report every element as visible and on screen
        jest.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
            width: 40,
            height: 40,
            top: 10,
            left: 10,
            bottom: 50,
            right: 50
        });
        Element.prototype.scrollIntoView = jest.fn();
        window.scrollTo = jest.fn();
        setPageLocation();
        document.body.innerHTML = '';
        window.__chaseOfferAdderRunning = false;
    });

    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    test('adds every un-added offer on every card, then reports a summary', async () => {
        const { page } = startRun({ accounts: twoCards });
        await jest.advanceTimersByTimeAsync(120000);

        // Recommended row (both carousel pages) and the grid; already-added offers untouched
        expect(page.clicks).toEqual(['Pandora', 'Warby Parker', 'Cole Haan', 'Redken', 'Blueland']);

        const [completed] = sentMessages('script_completed');
        expect(completed.stats.totalOffersAdded).toBe(5);
        expect(completed.stats.breakdown).toEqual([
            {
                account: 'Sapphire...1234',
                offers: 4,
                offerNames: ['Pandora', 'Warby Parker', 'Cole Haan', 'Redken']
            },
            { account: 'Freedom...5678', offers: 1, offerNames: ['Blueland'] }
        ]);
    });

    test('still switches cards with the pre-October combobox picker', async () => {
        const { page } = startRun({ accounts: twoCards, picker: 'combobox' });
        await jest.advanceTimersByTimeAsync(120000);

        expect(page.clicks).toContain('Blueland');
        expect(sentMessages('account_switched')[0].message).toContain('Freedom...5678');
    });

    test('covers every card when the run starts on a card other than the first', async () => {
        const accounts = [
            { name: 'Sapphire...1234', grid: [{ name: 'Pandora' }] },
            { name: 'Freedom...5678', grid: [{ name: 'Blueland' }] },
            { name: 'Ink...9012', grid: [{ name: 'Logitech' }] }
        ];
        const { page } = startRun({ accounts, startAccount: 1 });
        await jest.advanceTimersByTimeAsync(120000);

        expect([...page.clicks].sort()).toEqual(['Blueland', 'Logitech', 'Pandora']);
        const [completed] = sentMessages('script_completed');
        expect(completed.stats.accountsProcessed).toBe(3);
    });

    test('saves progress to storage so a reopened popup can restore it', async () => {
        startRun({ accounts: twoCards });
        await jest.advanceTimersByTimeAsync(3000);

        expect(chrome.storage.local.set).toHaveBeenCalledWith(
            expect.objectContaining({ chaseOfferProgress: { current: 1, total: 3 } })
        );
    });

    test('Pause stops clicking until Resume', async () => {
        const { page, scriptListener } = startRun({ accounts: twoCards });
        await jest.advanceTimersByTimeAsync(1200); // first offer clicked
        scriptListener({ action: 'pause' });
        await jest.advanceTimersByTimeAsync(30000);
        expect(page.clicks).toEqual(['Pandora']);

        scriptListener({ action: 'resume' });
        await jest.advanceTimersByTimeAsync(120000);
        expect(page.clicks).toHaveLength(5);
    });

    test('pausing during startup does not start a second, duplicate run', async () => {
        const { page, scriptListener } = startRun({ accounts: twoCards });
        scriptListener({ action: 'pause' }); // before the 1s startup delay ends
        await jest.advanceTimersByTimeAsync(5000);
        scriptListener({ action: 'resume' });
        await jest.advanceTimersByTimeAsync(120000);

        expect(page.clicks).toEqual(['Pandora', 'Warby Parker', 'Cole Haan', 'Redken', 'Blueland']);
        // A second loop would run its own retries and announce an extra account switch
        expect(sentMessages('switching_account')).toHaveLength(2);
    });

    describe('guards', () => {
        test.each([
            [
                'rejects (popup closed)',
                () => Promise.reject(new Error('Receiving end does not exist'))
            ],
            [
                'throws (extension reloaded)',
                () => {
                    throw new Error('Extension context invalidated.');
                }
            ]
        ])('a sendMessage that %s does not stop the run or leak an error', async (_name, impl) => {
            const unhandled = jest.fn();
            process.on('unhandledRejection', unhandled);
            chrome.runtime.sendMessage.mockImplementation(impl);

            const { page } = startRun({ accounts: twoCards });
            await jest.advanceTimersByTimeAsync(120000);
            jest.useRealTimers();
            await new Promise(resolve => setTimeout(resolve, 0));
            process.off('unhandledRejection', unhandled);

            expect(unhandled).not.toHaveBeenCalled();
            expect(page.clicks).toHaveLength(5);
            expect(chrome.storage.local.set).toHaveBeenLastCalledWith(
                expect.objectContaining({
                    chaseOfferStatus: expect.objectContaining({ status: 'script_completed' })
                })
            );
        });

        test('refuses to run on a non-Chase page', async () => {
            setPageLocation('chase.com.evil.example');
            const { page } = startRun({ accounts: twoCards });
            await jest.advanceTimersByTimeAsync(10000);

            expect(page.clicks).toEqual([]);
            expect(sentMessages('click_error')[0].message).toBe('This page is not a Chase page.');
            expect(chrome.storage.local.set).not.toHaveBeenCalled();
        });

        test('a second ADD OFFERS click while running adds nothing extra', async () => {
            const { page } = startRun({ accounts: twoCards });
            await jest.advanceTimersByTimeAsync(1200);

            runInjectedScript();
            await jest.advanceTimersByTimeAsync(120000);

            expect(sentMessages('already_running')).toHaveLength(1);
            expect(page.clicks).toEqual([
                'Pandora',
                'Warby Parker',
                'Cole Haan',
                'Redken',
                'Blueland'
            ]);
            expect(sentMessages('script_completed')).toHaveLength(1);
        });

        test('stops listening for Pause once the run completes', async () => {
            const { scriptListener } = startRun({ accounts: twoCards });
            await jest.advanceTimersByTimeAsync(120000);

            expect(chrome.runtime.onMessage.removeListener).toHaveBeenCalledWith(scriptListener);
        });

        test('can run again after a run completes', async () => {
            startRun({ accounts: twoCards });
            await jest.advanceTimersByTimeAsync(120000);

            runInjectedScript();
            await jest.advanceTimersByTimeAsync(60000);

            expect(sentMessages('already_running')).toHaveLength(0);
            expect(sentMessages('script_started')).toHaveLength(2);
        });
    });

    describe('page navigation', () => {
        test('goes back when a click landed on an offer detail page', async () => {
            setPageLocation('secure.chase.com', '#/dashboard/merchantOffers/offer-hub/detail');
            jest.spyOn(window.history, 'back').mockImplementation(() => {
                window.location.hash = '#/dashboard/merchantOffers/offer-hub';
            });

            const { page } = startRun({ accounts: twoCards });
            await jest.advanceTimersByTimeAsync(120000);

            expect(window.history.back).toHaveBeenCalledTimes(1);
            expect(page.clicks).toHaveLength(5);
        });

        test('keeps waiting while the page is loading instead of moving to the next card', async () => {
            const accounts = [
                { name: 'Sapphire...1234', grid: [] },
                { name: 'Freedom...5678', grid: [{ name: 'Blueland' }] }
            ];
            const { page } = startRun({ accounts });
            const skeleton = document.createElement('div');
            skeleton.setAttribute('data-testid', 'skeleton');
            document.body.append(skeleton);

            // Five retries would normally give up after ~10s
            await jest.advanceTimersByTimeAsync(30000);
            expect(sentMessages('switching_account')).toHaveLength(0);

            accounts[0].grid.push({ name: 'Cole Haan' });
            skeleton.remove();
            page.render();
            await jest.advanceTimersByTimeAsync(120000);

            expect(page.clicks).toEqual(['Cole Haan', 'Blueland']);
        });

        test.each([
            [
                'the option id attribute',
                'combobox',
                { 'data-account-id': '987654321' },
                '/dashboard/merchantOffers/offer-hub?accountId=987654321'
            ],
            [
                'the plain offer hub when the option has no id',
                'sheet',
                {},
                '/dashboard/merchantOffers/offer-hub'
            ]
        ])(
            'recovers from the overview redirect using %s, never digits in its text',
            async (_label, picker, optionAttributes, expectedHash) => {
                const accounts = [
                    { name: 'Sapphire 4111222233', grid: [] },
                    {
                        name: 'Freedom 5500111122',
                        grid: [{ name: 'Blueland' }],
                        optionAttributes
                    }
                ];
                const { page } = startRun({ accounts, picker, redirectOnSwitch: true });
                await jest.advanceTimersByTimeAsync(120000);

                expect(window.location.hash).toBe(expectedHash);
                expect(page.clicks).toEqual(['Blueland']);
            }
        );
    });

    describe('pages that never settle', () => {
        const oneCard = [{ name: 'Sapphire...1234', grid: [{ name: 'Pandora' }] }];

        test('ignores a hidden loading marker', async () => {
            startRun({ accounts: oneCard });
            const spinner = document.createElement('div');
            spinner.className = 'loadingSpinner';
            document.body.append(spinner);
            const visible = { width: 40, height: 40, top: 10, left: 10, bottom: 50, right: 50 };
            jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function () {
                return this === spinner ? { ...visible, width: 0, height: 0 } : visible;
            });

            await jest.advanceTimersByTimeAsync(120000);

            expect(sentMessages('script_completed')).toHaveLength(1);
        });

        test('finishes even when a loading marker never goes away', async () => {
            startRun({ accounts: oneCard });
            const skeleton = document.createElement('div');
            skeleton.setAttribute('data-testid', 'skeleton');
            document.body.append(skeleton);

            await jest.advanceTimersByTimeAsync(300000);

            expect(sentMessages('script_completed')).toHaveLength(1);
        });

        test('clicks an offer with no identifier only once when Chase ignores the click', async () => {
            const tile = document.createElement('a');
            tile.setAttribute('role', 'button');
            tile.setAttribute('data-cy', 'commerce-tile');
            tile.innerHTML = '<svg data-cy="commerce-tile-button"></svg>';
            const clicks = jest.fn();
            tile.addEventListener('click', clicks);
            document.body.append(tile);

            runInjectedScript();
            await jest.advanceTimersByTimeAsync(60000);

            expect(clicks).toHaveBeenCalledTimes(1);
            expect(sentMessages('script_completed')).toHaveLength(1);
        });
    });
});
