const runButton = document.getElementById('runScriptButton');
const pauseButton = document.getElementById('pauseButton');
const statusDiv = document.getElementById('status');
const progressContainer = document.getElementById('progressContainer');
const progressFill = document.querySelector('.progress-fill');
const progressText = document.querySelector('.progress-text');
const statsContainer = document.getElementById('statsContainer');

// Dog images
const dogHeader = document.getElementById('dog-header');
const dogWorking = document.getElementById('dog-working');
const dogSuccess = document.getElementById('dog-success');

document.getElementById('footerText').textContent =
    `v${chrome.runtime.getManifest().version} | by fkm`;

let isPaused = false;

// Helper to switch dog images
function showDog(type) {
    // Hide all first
    dogHeader.style.display = 'none';
    dogWorking.style.display = 'none';
    dogSuccess.style.display = 'none';

    // Show requested one
    if (type === 'working') {
        dogWorking.style.display = 'block';
    } else if (type === 'success') {
        dogSuccess.style.display = 'block';
    } else {
        dogHeader.style.display = 'block';
    }
}

// Helper function to update status with CSS classes
function updateStatus(message, statusClass) {
    statusDiv.textContent = message;
    statusDiv.className = statusClass;
}

// Helper function to update progress bar
function updateProgress(current, total) {
    if (total === 0) return;

    // Clamped: offers loaded later (carousel pages) can push current past the initial count
    const percentage = Math.min(100, Math.round((current / total) * 100));
    progressFill.style.width = `${percentage}%`;
    progressText.textContent = `${current}/${total} offers (${percentage}%)`;
}

// Helper function to display statistics
function displayStats(stats) {
    document.getElementById('totalOffers').textContent = stats.totalOffersAdded;
    document.getElementById('totalAccounts').textContent = stats.accountsProcessed;
    document.getElementById('totalTime').textContent = stats.timeTaken;

    const breakdownContainer = document.getElementById('statsBreakdown');
    breakdownContainer.replaceChildren();
    if (stats.breakdown && stats.breakdown.length > 0) {
        const title = document.createElement('div');
        title.className = 'breakdown-title';
        title.textContent = 'By Account:';
        breakdownContainer.appendChild(title);
        stats.breakdown.forEach(item => {
            const div = document.createElement('div');
            div.className = 'breakdown-item';
            // Account names come from the Chase page, so set them as text, never as HTML
            const accountSpan = document.createElement('span');
            accountSpan.className = 'breakdown-account';
            accountSpan.textContent = String(item.account);
            const countSpan = document.createElement('span');
            countSpan.className = 'breakdown-count';
            countSpan.textContent = `${Number(item.offers) || 0} offers`;
            div.append(accountSpan, countSpan);
            breakdownContainer.appendChild(div);

            if (item.offerNames && item.offerNames.length > 0) {
                const namesDiv = document.createElement('div');
                namesDiv.className = 'breakdown-names';
                namesDiv.textContent = item.offerNames.join(', ');
                breakdownContainer.appendChild(namesDiv);
            }
        });
    }

    statsContainer.style.display = 'block';
}

// Only inject into Chase's web app. activeTab exposes tab.url after the user
// clicks the extension, so we can check it before injecting. Any HTTPS host on
// chase.com is accepted because Chase serves the dashboard from several
// secure*.chase.com hostnames.
function isAllowedChaseUrl(url) {
    try {
        const parsed = new URL(url);
        const host = parsed.hostname;
        return (
            parsed.protocol === 'https:' && (host === 'chase.com' || host.endsWith('.chase.com'))
        );
    } catch {
        return false;
    }
}

// Helper function to show Chrome notification
function showNotification(stats) {
    chrome.notifications.create({
        type: 'basic',
        iconUrl: 'images/icon128.png',
        title: 'Chase Offers Complete!',
        message: `Added ${stats.totalOffersAdded} offers across ${stats.accountsProcessed} accounts in ${stats.timeTaken}`,
        priority: 2
    });
}

// Applies a status update from the injected script, whether it just arrived live
// or was restored from storage after the popup was closed and reopened mid-run.
const SAVED_STATUS_KEYS = ['chaseOfferStatus', 'chaseOfferProgress'];

const RUNNING_STATUSES = [
    'script_started',
    'buttons_counted',
    'offer_clicked',
    'script_paused',
    'script_resumed',
    'switching_account',
    'account_switched',
    'click_error'
];

function applyStatusUpdate(request) {
    console.log('Applying status update:', request);

    // Any in-progress message (possibly the only one restored on reopen) means the run controls belong on screen
    if (RUNNING_STATUSES.includes(request.status)) {
        isPaused = request.status === 'script_paused';
        pauseButton.textContent = isPaused ? 'Resume' : 'Pause';
        pauseButton.style.display = 'inline-block';
        progressContainer.style.display = 'block';
        statsContainer.style.display = 'none';
        showDog(isPaused ? 'header' : 'working');
    }

    if (request.status === 'script_started') {
        updateStatus('Adding offers...', 'status-running');
    } else if (request.status === 'buttons_counted') {
        updateStatus(request.message, 'status-running');
        if (request.total) {
            updateProgress(0, request.total);
        }
    } else if (request.status === 'offer_clicked') {
        updateStatus(request.message, 'status-running');
        if (request.current && request.total) {
            updateProgress(request.current, request.total);
        }
    } else if (request.status === 'script_paused') {
        updateStatus('Paused', 'status-paused');
    } else if (request.status === 'script_resumed') {
        updateStatus('Adding offers...', 'status-running');
    } else if (request.status === 'switching_account') {
        updateStatus(request.message, 'status-running');
    } else if (request.status === 'account_switched') {
        updateStatus(request.message, 'status-running');
    } else if (request.status === 'already_running') {
        // The new copy exited without running; show the running copy's saved state,
        // which keeps Pause/Resume in sync if that run is currently paused
        chrome.storage.local.get(SAVED_STATUS_KEYS, result => {
            restoreSavedStatus(result);
            pauseButton.style.display = 'inline-block';
            progressContainer.style.display = 'block';
            updateStatus('Automation is already running on this page.', 'status-warning');
        });
    } else if (request.status === 'script_completed') {
        updateStatus('Completed!', 'status-success');
        pauseButton.style.display = 'none';
        progressContainer.style.display = 'none';
        displayStats(request.stats);
        showDog('success');
    } else if (request.status === 'click_error') {
        updateStatus(`Error: ${request.message}`, 'status-error');
    }
}

// --- Listener for Messages from Injected Script ---
chrome.runtime.onMessage.addListener((request, _sender, _sendResponse) => {
    applyStatusUpdate(request);

    // Only notify for a completion that just happened live, not one restored from storage
    if (request.status === 'script_completed') {
        showNotification(request.stats);
    }

    return false;
});

// Pause button click handler
pauseButton.addEventListener('click', () => {
    isPaused = !isPaused;

    // Send message to content script to pause/resume
    chrome.tabs.query({ active: true, currentWindow: true }, tabs => {
        if (tabs.length > 0) {
            chrome.tabs.sendMessage(tabs[0].id, {
                action: isPaused ? 'pause' : 'resume'
            });
        }
    });
});

// --- Button Click Handler ---
runButton.addEventListener('click', () => {
    updateStatus('Injecting script...', 'status-running');
    isPaused = false;
    pauseButton.textContent = 'Pause';
    statsContainer.style.display = 'none';
    showDog('working');

    // --- Script Injection Logic ---
    // Get the current active tab
    chrome.tabs.query({ active: true, currentWindow: true }, tabs => {
        if (tabs.length > 0) {
            const targetTabId = tabs[0].id;

            if (!isAllowedChaseUrl(tabs[0].url)) {
                console.warn('Popup: Active tab is not a Chase page, refusing to inject.');
                updateStatus('Open your Chase Offers page first.', 'status-warning');
                pauseButton.style.display = 'none';
                showDog('header');
                return;
            }

            console.log(`Popup: Attempting to inject script into tab: ${targetTabId}`);
            updateStatus('Running...', 'status-running');

            // Execute the script on the active tab
            chrome.scripting
                .executeScript({
                    target: { tabId: targetTabId },
                    files: ['injected-script.js']
                })
                .then(() => {
                    console.log('Popup: Script injected successfully.');
                    // NOTE: We DON'T close the popup here, so the user can see status messages
                    // window.close();
                })
                .catch(err => {
                    console.error(`Popup script error: Failed to inject script: ${err}`);
                    updateStatus(`Injection Error: ${err.message}`, 'status-error');
                    pauseButton.style.display = 'none';
                });
        } else {
            console.error('Popup script error: No active tab found.');
            updateStatus('Error: No active tab found.', 'status-error');
            pauseButton.style.display = 'none';
        }
    }); // --- End of Script Injection Logic ---
}); // --- End of Button Click Handler ---

// Restore the last known status when the popup is opened/reopened, so progress
// and pause state survive the popup being closed mid-run.
function restoreSavedStatus(result) {
    const { chaseOfferStatus, chaseOfferProgress } = result || {};
    if (!chaseOfferStatus) {
        updateStatus('Ready', 'status-idle');
        return;
    }
    applyStatusUpdate(chaseOfferStatus);
    if (chaseOfferProgress && RUNNING_STATUSES.includes(chaseOfferStatus.status)) {
        updateProgress(chaseOfferProgress.current, chaseOfferProgress.total);
    }
}

// A saved "running" status outlives the run when the tab is reloaded or Chrome restarts,
// so only restore it if the active tab still has a live run.
function checkRunIsLive(callback) {
    chrome.tabs.query({ active: true, currentWindow: true }, tabs => {
        const tab = tabs[0];
        if (!tab || !isAllowedChaseUrl(tab.url)) return callback(false);
        chrome.scripting
            .executeScript({
                target: { tabId: tab.id },
                func: () => !!window.__chaseOfferAdderRunning
            })
            .then(results => callback(Boolean(results && results[0] && results[0].result)))
            .catch(() => callback(false));
    });
}

chrome.storage.local.get(SAVED_STATUS_KEYS, result => {
    const saved = result && result.chaseOfferStatus;
    if (!saved || !RUNNING_STATUSES.includes(saved.status)) return restoreSavedStatus(result);
    checkRunIsLive(isLive => restoreSavedStatus(isLive ? result : {}));
});
