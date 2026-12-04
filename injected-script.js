// Automation script injected into the Chase Offers page by popup.js (via
// chrome.scripting.executeScript({ files: [...] })). It takes no arguments.
// Under Jest, `module` exists and the function is exported for tests to call;
// in the browser, `module` is undefined and the function runs on injection.
function chaseOfferAdderScript() {
    // The popup may be closed (no receiver: rejected promise) or the extension reloaded
    // mid-run (context invalidated: thrown error). Neither may surface on the Chase page.
    const safeSend = payload => {
        try {
            const pending = chrome.runtime.sendMessage(payload);
            if (pending && pending.catch) pending.catch(() => {});
        } catch {
            // Nothing to do: the run goes on without a popup.
        }
    };

    // Defense in depth: the popup already checks the tab URL, but never run
    // the automation (which clicks around and reads the DOM) on a non-Chase page.
    // Both guard messages bypass reportStatus so they don't overwrite a running copy's saved state.
    if (!/(^|\.)chase\.com$/.test(window.location.hostname)) {
        safeSend({
            status: 'click_error',
            message: 'This page is not a Chase page.'
        });
        return;
    }

    // Each click of "ADD OFFERS" injects a fresh copy of this function. Without
    // a guard, two copies would both register message listeners and both click
    // offers, doubling counts and racing each other.
    if (window.__chaseOfferAdderRunning) {
        safeSend({ status: 'already_running' });
        return;
    }
    window.__chaseOfferAdderRunning = true;

    // Persist every status update so the popup can restore its UI after being closed/reopened
    const reportStatus = payload => {
        safeSend(payload);
        // Progress is saved separately: the latest message (e.g. account_switched) often has no counts
        const update = { chaseOfferStatus: payload };
        if (payload.status === 'script_started') {
            update.chaseOfferProgress = null;
        } else if (payload.total) {
            update.chaseOfferProgress = { current: payload.current || 0, total: payload.total };
        }
        try {
            chrome.storage.local.set(update);
        } catch (err) {
            console.log('Could not persist status to storage:', err);
        }
    };

    // Let the popup know the script has started executing on the page
    const scriptStartTime = Date.now();
    reportStatus({ status: 'script_started' });

    console.log('Executing Chase Offer Script...');

    // --- Configuration & Helpers ---
    // Updated selectors for new Chase UI (Nov 2025)
    // Chase now uses SVG elements instead of mds-icon elements
    // Second selector: "Recommended offers" tiles (Oct 2026), whose "+" icon only renders while not yet added
    const addButtonSelector = '[data-cy="commerce-tile-button"], [data-testid="offer-accent-add"]';
    const offerTileSelector =
        '[data-cy="commerce-tile"], [data-testid="commerce-tile"], [data-cy="offer"]';
    // Recommended row shows 5 of ~20 offers; the rest load via its right arrow
    const carouselNextSelector = '[data-testid="carouselRightChevron"]:not([disabled])';
    const maxCarouselPagesPerAccount = 10; // safety cap in case the arrow never disables
    let carouselPagesAdvanced = 0;
    const checkmarkSelector = 'svg[data-cy="commerce-tile-icon"]'; // Checkmark icon for added offers
    // Account switcher (Oct 2026): a trigger button that opens a bottom sheet (#accountSelectorSheet).
    // The pre-Oct-2026 combobox/listbox selectors are kept as fallbacks in case Chase A/B tests both.
    const accountSelector =
        '[data-testid="account-selector-trigger"], [data-testid="select-credit-card-account"]';
    const accountOptionSelector =
        '#accountSelectorSheet .accountSelectorListItem, ul[role="listbox"]#menu li[role="option"]';
    const accountOptionLabelSelector = '.accountSelectorListLabel, [class*="iappo6m"]';

    // --- Core Functions ---
    let isPaused = false;
    let isWaitingForResume = false;
    let totalButtonsInCurrentView = 0;
    let buttonsClickedInCurrentView = 0;
    let totalButtonsClickedOverall = 0;
    const processedOffersInCurrentAccount = new Set(); // Track processed offers to avoid duplicates
    let currentAccountOfferNames = []; // Names of offers added for the current account

    // Statistics tracking
    const accountStats = []; // Track offers per account
    let currentAccountName = (() => {
        // Detect current account from the combobox display text
        const combobox = document.querySelector(accountSelector);
        if (combobox) {
            const displayText = combobox.querySelector('[data-mds-select-value-text="true"]');
            if (displayText) return displayText.textContent.trim();
            if (combobox.textContent) return combobox.textContent.trim();
        }
        return 'Account 1';
    })();
    // Cards are picked by name, not position: the run can start on any card, and the
    // picker list (needed to know the position) only exists while it is open.
    const processedAccountNames = new Set([currentAccountName]);

    function getAccountOptionName(option, index) {
        const nameEl = option.querySelector(accountOptionLabelSelector);
        return (
            (nameEl && nameEl.textContent.trim()) ||
            (option.textContent && option.textContent.trim()) ||
            `Account ${index + 1}`
        );
    }

    // Listen for pause/resume messages from popup; removed when the run completes
    const onPauseResume = (request, _sender, _sendResponse) => {
        if (request.action === 'pause') {
            isPaused = true;
            reportStatus({ status: 'script_paused' });
        } else if (request.action === 'resume') {
            isPaused = false;
            reportStatus({ status: 'script_resumed' });
            if (isWaitingForResume) {
                isWaitingForResume = false;
                addNextItem(); // Continue from where we left off
            }
        }
        return false;
    };
    chrome.runtime.onMessage.addListener(onPauseResume);

    async function waitForResume() {
        if (isPaused) {
            // Deliberately not setting isWaitingForResume: this caller resumes itself when the
            // poll sees !isPaused. Setting it made the resume handler start a second, parallel loop.
            return new Promise(resolve => {
                const checkPause = setInterval(() => {
                    if (!isPaused) {
                        clearInterval(checkPause);
                        resolve();
                    }
                }, 100);
            });
        }
    }

    // Human-readable merchant name for the completion summary (identifiers are opaque ids like FIGG:1901527)
    function getOfferName(button) {
        const offerTile = button.closest(offerTileSelector);
        const nameEl =
            offerTile && offerTile.querySelector('.offerMerchantName, .titleTagVariant2Container');
        return (nameEl && nameEl.textContent.trim()) || getOfferIdentifier(button);
    }

    function getOfferIdentifier(button) {
        // Create a unique identifier for an offer based on its tile content
        const offerTile = button.closest(offerTileSelector);
        if (!offerTile) {
            console.log('Could not find commerce-tile for button');
            return null;
        }

        // Try to get offer ID from the tile's id attribute (e.g., "carousel_0_FIGG:1887586")
        const tileId = offerTile.getAttribute('id');
        if (tileId) {
            console.log('Found offer ID from tile id:', tileId);
            return tileId;
        }

        // Try aria-label which contains merchant name (e.g., "1 of 20 [solidcore] 15% cash back Add Offer")
        const ariaLabel = offerTile.getAttribute('aria-label');
        if (ariaLabel) {
            // Extract merchant name from aria-label
            const merchantMatch = ariaLabel.match(/\[(.*?)\]/);
            if (merchantMatch) {
                const merchantName = merchantMatch[1];
                console.log('Using merchant name as identifier:', merchantName);
                return merchantName;
            }
            // Fallback to full aria-label
            console.log('Using aria-label as identifier:', ariaLabel);
            return ariaLabel;
        }

        // Last resort: try to find merchant name in tile text
        const merchantSpan = offerTile.querySelector('.mds-body-small-heavier');
        if (merchantSpan) {
            const merchantName = merchantSpan.textContent.trim();
            console.log('Using merchant span text as identifier:', merchantName);
            return merchantName;
        }
    }

    function getAccountIdFromOption(option) {
        if (!option) return null;

        // Only look at attributes on the option element itself. Scanning the
        // option's full HTML (including its text) could pick up unrelated
        // numbers, such as a card's masked digits, and put them in the URL.
        const idPattern = /(?<!\d)\d{8,15}(?!\d)/;
        const attrs = ['value', 'data-value', 'data-account-id', 'id'];
        for (const attr of attrs) {
            const val = option.getAttribute(attr);
            if (val) {
                const match = val.match(idPattern);
                if (match) return match[0];
            }
        }

        for (const { name, value } of Array.from(option.attributes)) {
            if (attrs.includes(name)) continue;
            const match = value.match(idPattern);
            if (match) return match[0];
        }

        return null;
    }

    const safeClick = element => {
        if (!element) return;
        if (typeof element.click === 'function') {
            element.click();
        } else {
            console.log('Element does not support .click(), dispatching MouseEvent');
            const event = new MouseEvent('click', {
                bubbles: true,
                cancelable: true,
                view: window
            });
            element.dispatchEvent(event);
        }
    };

    // Offers whose button can be clicked now and that were not added or clicked yet.
    // Both the progress count and the click loop use this, so they always agree.
    function findClickableButtons() {
        const addButtons = Array.from(document.querySelectorAll(addButtonSelector));
        return addButtons.filter(button => {
            const rect = button.getBoundingClientRect();
            const inCarousel = button.closest('[data-testid*="carousel"]');
            const isVisible = rect.width > 0 && rect.height > 0;

            // Accept carousel items even if not currently visible (they can be scrolled to)
            if (!isVisible && !inCarousel) {
                return false;
            }

            const parentButton = button.closest('button, [role="button"]') || button;
            const isClickable =
                !parentButton.disabled && window.getComputedStyle(parentButton).display !== 'none';

            if (!isClickable) {
                return false;
            }

            // Check if this offer tile already has a checkmark or success alert (already added)
            const offerTile = button.closest(
                '[data-cy*="offer-tile"], [data-testid*="offer-tile"], [data-cy="commerce-tile"], [data-testid="commerce-tile"]'
            );

            if (offerTile) {
                const hasCheckmark = offerTile.querySelector(checkmarkSelector);
                const hasSuccessAlert = offerTile.querySelector(
                    '[data-testid="offer-tile-alert-container-success"], [data-cy="offer-tile-alert-container-success"]'
                );

                if (hasCheckmark || hasSuccessAlert) {
                    return false;
                }
            }

            return !processedOffersInCurrentAccount.has(getOfferKey(button));
        });
    }

    // An offer with no readable identifier is tracked by its button element, so a click
    // that Chase ignores is not repeated forever.
    function getOfferKey(button) {
        return getOfferIdentifier(button) ?? button;
    }

    function countClickableButtons() {
        const count = new Set(findClickableButtons().map(getOfferKey)).size;
        console.log(`[COUNT] Unique clickable offers: ${count}`);
        return count;
    }

    function completeAutomation() {
        if (buttonsClickedInCurrentView > 0) {
            accountStats.push({
                account: currentAccountName,
                offers: buttonsClickedInCurrentView,
                offerNames: currentAccountOfferNames
            });
        }

        window.__chaseOfferAdderRunning = false;
        chrome.runtime.onMessage.removeListener(onPauseResume);

        const durationMs = Date.now() - scriptStartTime;
        const minutes = Math.floor(durationMs / 60000);
        const seconds = Math.floor((durationMs % 60000) / 1000);
        const timeTaken = minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;

        reportStatus({
            status: 'script_completed',
            message: 'All offers processed',
            stats: {
                totalOffersAdded: totalButtonsClickedOverall,
                accountsProcessed: Math.max(accountStats.length, 1),
                timeTaken,
                breakdown: accountStats
            }
        });
    }

    function switchToNextAccount() {
        const combobox = document.querySelector(accountSelector);
        if (!combobox) return false;

        // Notify user that we're switching/checking the next account
        reportStatus({
            status: 'switching_account',
            message: `Finished adding offers for ${currentAccountName}. Looking for next account...`
        });

        // Click the trigger to open the account sheet/dropdown
        safeClick(combobox);

        // Wait for it to open and select next account
        setTimeout(async () => {
            if (isPaused) {
                await waitForResume();
            }

            // The sheet renders (with animation) after the click — poll up to ~3s for its options
            let freshOptions = [];
            for (let attempt = 0; attempt < 20 && freshOptions.length === 0; attempt++) {
                freshOptions = document.querySelectorAll(accountOptionSelector);
                if (freshOptions.length === 0) {
                    await new Promise(resolve => setTimeout(resolve, 150));
                }
            }

            const optionNames = Array.from(freshOptions, getAccountOptionName);
            const nextIndex = optionNames.findIndex(name => !processedAccountNames.has(name));

            if (nextIndex !== -1) {
                const option = freshOptions[nextIndex];
                processedAccountNames.add(optionNames[nextIndex]);

                safeClick(option);

                // Set up a listener to catch and correct the overview redirect
                let checkCount = 0;
                const checkInterval = setInterval(() => {
                    checkCount++;
                    const hash = (window.location && window.location.hash) || '';
                    if (hash.includes('/dashboard/overview')) {
                        clearInterval(checkInterval);
                        console.log(
                            'Detected redirect to overview, navigating back to offers hub...'
                        );
                        const accountId = getAccountIdFromOption(option);
                        if (window.location) {
                            if (accountId) {
                                window.location.hash = `/dashboard/merchantOffers/offer-hub?accountId=${accountId}`;
                            } else {
                                window.location.hash = '/dashboard/merchantOffers/offer-hub';
                            }
                        }
                    }
                    if (checkCount >= 20) {
                        // check for 2 seconds
                        clearInterval(checkInterval);
                    }
                }, 100);

                // Scroll to top of page to ensure we start from the beginning
                window.scrollTo({ top: 0, behavior: 'smooth' });

                // Wait for account switch to complete before continuing (longer wait for account switches)
                setTimeout(() => {
                    // Save stats for previous account before switching
                    if (buttonsClickedInCurrentView > 0) {
                        accountStats.push({
                            account: currentAccountName,
                            offers: buttonsClickedInCurrentView,
                            offerNames: currentAccountOfferNames
                        });
                    }

                    currentAccountName = optionNames[nextIndex];

                    // Reset processed offers set for new account
                    processedOffersInCurrentAccount.clear();
                    currentAccountOfferNames = [];
                    carouselPagesAdvanced = 0;
                    console.log('Cleared processed offers for new account');

                    // Count buttons in new account
                    totalButtonsInCurrentView = countClickableButtons();
                    buttonsClickedInCurrentView = 0;

                    reportStatus({
                        status: 'account_switched',
                        message: `Switched to account: ${currentAccountName}. Found ${totalButtonsInCurrentView} offers to add.`
                    });

                    if (!isPaused) {
                        addNextItem();
                    } else {
                        isWaitingForResume = true;
                    }
                }, 2500);
            } else {
                // No more accounts. Close the dropdown first.
                safeClick(combobox);
                completeAutomation();
            }
        }, 500);

        return true;
    }

    let retryCount = 0;
    const maxRetries = 5; // Increased from 3 to 5 for better reliability
    const retryDelay = 2000; // Increased from 1000ms to 2000ms
    let loadingWaits = 0;
    const maxLoadingWaits = 30; // 30 waits x 2s retry delay = 1 minute

    const addNextItem = async () => {
        if (isPaused) {
            await waitForResume();
        }

        // Check if we are currently on the offer-activated or detail page
        const hash = (window.location && window.location.hash) || '';
        if (hash.includes('offer-activated') || hash.includes('/detail')) {
            console.log('Currently on detail/activated page, navigating back to offers hub...');
            window.history.back();
            setTimeout(() => {
                if (!isPaused) {
                    addNextItem();
                } else {
                    isWaitingForResume = true;
                }
            }, 1500); // Wait 1.5s for back navigation to complete and page to load/settle
            return;
        }

        console.log('Executing: addNextItem() - Looking for next button');

        const buttonsToClick = findClickableButtons();
        console.log('Found', buttonsToClick.length, 'offers to add');

        if (buttonsToClick.length === 0) {
            console.log('No buttons found, retry count:', retryCount);

            // Load the next set of Recommended offers before retrying or switching accounts
            const nextCarouselButton = document.querySelector(carouselNextSelector);
            if (nextCarouselButton && carouselPagesAdvanced < maxCarouselPagesPerAccount) {
                carouselPagesAdvanced++;
                console.log(`Loading next set of carousel offers (page ${carouselPagesAdvanced})`);
                safeClick(nextCarouselButton);
                retryCount = 0;
                setTimeout(() => {
                    if (!isPaused) {
                        addNextItem();
                    } else {
                        isWaitingForResume = true;
                    }
                }, 1500);
                return;
            }

            // Keep waiting while the page shows a loading marker. Hidden markers don't count
            // (pages keep hidden spinners around), and the wait is capped so a marker that
            // never goes away cannot hold the run forever.
            const isLoading = Array.from(
                document.querySelectorAll(
                    '[data-testid*="skeleton"], [class*="skeleton"], [class*="loading"], [aria-busy="true"]'
                )
            ).some(el => {
                const rect = el.getBoundingClientRect();
                return rect.width > 0 && rect.height > 0;
            });

            if (isLoading && loadingWaits < maxLoadingWaits) {
                loadingWaits++;
                console.log('Page is still loading content, resetting retry count');
                retryCount = 0;
            }

            if (retryCount < maxRetries) {
                retryCount++;
                console.log(
                    `Retrying in ${retryDelay / 1000} seconds... (attempt ${retryCount} of ${maxRetries})`
                );
                setTimeout(() => {
                    if (!isPaused) {
                        addNextItem();
                    } else {
                        isWaitingForResume = true;
                    }
                }, retryDelay);
                return;
            }

            if (switchToNextAccount()) {
                console.log('Switching to next account...');
                return;
            }

            completeAutomation();
            return;
        }

        // Reset retry count when we find buttons
        retryCount = 0;
        loadingWaits = 0;

        // Pick the first button to click (sequential)
        const buttonToClick = buttonsToClick[0];

        try {
            // Scroll the button into view if it's not in viewport
            const rect = buttonToClick.getBoundingClientRect();
            const isInViewport =
                rect.top >= 0 &&
                rect.left >= 0 &&
                rect.bottom <= window.innerHeight &&
                rect.right <= window.innerWidth;

            if (!isInViewport) {
                buttonToClick.scrollIntoView({ behavior: 'auto', block: 'center' });
            }

            processedOffersInCurrentAccount.add(getOfferKey(buttonToClick));
            currentAccountOfferNames.push(getOfferName(buttonToClick) || 'Unknown offer');

            // Click the button wrapper or SVG directly
            const parentButton = buttonToClick.closest('button, [role="button"]') || buttonToClick;
            safeClick(parentButton);

            buttonsClickedInCurrentView++;
            totalButtonsClickedOverall++;

            // Report progress
            reportStatus({
                status: 'offer_clicked',
                message: `Added offer ${buttonsClickedInCurrentView} of ${totalButtonsInCurrentView} (${totalButtonsClickedOverall} total)`,
                current: totalButtonsClickedOverall,
                total:
                    totalButtonsInCurrentView +
                    accountStats.reduce((sum, acc) => sum + acc.offers, 0)
            });

            // Wait 1.5 seconds to allow any page transitions to occur and settle
            // If it transitioned to detail page, the next addNextItem() call will detect it and call history.back()
            setTimeout(() => {
                if (!isPaused) {
                    addNextItem();
                } else {
                    isWaitingForResume = true;
                }
            }, 1500);
        } catch (err) {
            console.error('Error clicking button:', err);
            reportStatus({
                status: 'click_error',
                message: err.message
            });
            // Continue to next item even on error
            setTimeout(() => {
                if (!isPaused) {
                    addNextItem();
                } else {
                    isWaitingForResume = true;
                }
            }, 1500);
        }
    };

    // --- Start ---
    console.log('Starting automation on offers page...');

    // Scroll to top of page to ensure we start from the beginning
    window.scrollTo({ top: 0, behavior: 'smooth' });

    // Wait a moment for page to settle, then count and start
    setTimeout(() => {
        // Count all unique buttons across both Featured and All offers sections
        totalButtonsInCurrentView = countClickableButtons();
        buttonsClickedInCurrentView = 0;

        reportStatus({
            status: 'buttons_counted',
            message: `Found ${totalButtonsInCurrentView} unique offers to add`,
            total: totalButtonsInCurrentView
        });

        console.log(`Found ${totalButtonsInCurrentView} unique offers across all sections`);
        addNextItem();
    }, 1000);
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = chaseOfferAdderScript;
} else {
    chaseOfferAdderScript();
}
