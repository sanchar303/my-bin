// Firebase Imports (Modular)
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-app.js";
import { getDatabase, ref, push, set, get, remove, onValue } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-database.js";

// === FIREBASE CONFIG ===
const firebaseConfig = {
    apiKey: "AIzaSyArVkjjh2anee3G49wfxyed7fMsy_D2o4A",
    authDomain: "gigglebytes-57111.firebaseapp.com",
    databaseURL: "https://gigglebytes-57111-default-rtdb.firebaseio.com",
    projectId: "gigglebytes-57111",
    storageBucket: "gigglebytes-57111.firebasestorage.app",
    messagingSenderId: "225904754716",
    appId: "1:225904754716:web:e5afec9c34bc3bc2889fd9"
};

const app = initializeApp(firebaseConfig);
const db = getDatabase(app);

// === JSONBIN API ===
const MASTER_KEY = "$2a$10$4DtLi4mpq/m7aaL/aHER5.vE4mYjn8bF1Zguxp.a6RZBvUbQ3Au1K";
const ACCESS_KEY = "$2a$10$ewDRvi6uLkP30coGZ9FUnuyfYXezRysIfoLeJeVKaLPxqJazE8j5C";
const API_BASE = "https://api.jsonbin.io/v3/b";

// State
let currentActiveBinId = null;

// === UI HELPERS ===
function showToast(message, type = 'info') {
    const container = document.getElementById('toast-container');
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.innerText = message;
    container.appendChild(toast);
    setTimeout(() => { if(container.contains(toast)) container.removeChild(toast); }, 2900);
}

const getHeaders = (extraHeaders = {}) => ({
    "Content-Type": "application/json",
    "X-Master-Key": MASTER_KEY,
    "X-Access-Key": ACCESS_KEY,
    ...extraHeaders
});

// JSON Validation
const getValidJSON = (elementId) => {
    const raw = document.getElementById(elementId).value.trim();
    if (!raw) throw new Error("JSON editor cannot be empty.");
    try {
        return JSON.parse(raw);
    } catch (e) {
        throw new Error("Invalid JSON format.");
    }
};

// Log generic actions
async function logAction(action, binId, payload) {
    const logRef = push(ref(db, `my-bin/logs`));
    await set(logRef, { action, binId, payload, timestamp: new Date().toISOString() });
}

// === TAB NAVIGATION ===
document.getElementById('tab-create').addEventListener('click', () => {
    document.getElementById('tab-create').classList.add('active');
    document.getElementById('tab-browse').classList.remove('active');
    document.getElementById('section-create').classList.remove('hidden');
    document.getElementById('section-browse').classList.add('hidden');
});

document.getElementById('tab-browse').addEventListener('click', () => {
    document.getElementById('tab-browse').classList.add('active');
    document.getElementById('tab-create').classList.remove('active');
    document.getElementById('section-browse').classList.remove('hidden');
    document.getElementById('section-create').classList.add('hidden');
    
    // Reset Manage View when entering Browse tab
    document.getElementById('bin-list-view').classList.remove('hidden');
    document.getElementById('bin-manage-view').classList.add('hidden');
});

document.getElementById('btn-back-to-list').addEventListener('click', () => {
    document.getElementById('bin-manage-view').classList.add('hidden');
    document.getElementById('bin-list-view').classList.remove('hidden');
    currentActiveBinId = null;
});

// === REALTIME LIST SYNC ===
onValue(ref(db, 'my-bin/registry'), (snapshot) => {
    const listContainer = document.getElementById('bin-registry-list');
    listContainer.innerHTML = '';
    
    if(!snapshot.exists()) {
        listContainer.innerHTML = `<div style="text-align: center; color: #666; padding: 20px;">No public bins created yet. Be the first!</div>`;
        return;
    }

    const bins = snapshot.val();
    Object.keys(bins).reverse().forEach(binId => {
        const b = bins[binId];
        
        const item = document.createElement('div');
        item.className = 'bin-item';
        
        // Format Date
        const dateStr = new Date(b.createdAt).toLocaleDateString();

        item.innerHTML = `
            <div class="bin-item-info">
                <strong>${b.name || "Untitled Bin"}</strong>
                <span>${binId}</span>
            </div>
            <div class="bin-item-date">${dateStr}</div>
        `;
        
        // Click to Open/Read
        item.addEventListener('click', () => loadBinForManage(binId, b.name));
        listContainer.appendChild(item);
    });
});

// === PIN AUTHENTICATION SYSTEM ===
let pinResolvePromise = null;

function requestPinValidation() {
    document.getElementById('pin-modal').classList.remove('hidden');
    document.getElementById('auth-pin-input').value = '';
    document.getElementById('auth-pin-input').focus();
    return new Promise(resolve => { pinResolvePromise = resolve; });
}

document.getElementById('btn-confirm-pin').addEventListener('click', () => {
    const pin = document.getElementById('auth-pin-input').value.trim();
    if(pin.length !== 4 || !/^\d{4}$/.test(pin)) {
        showToast("Enter a valid 4-digit PIN", "error");
        return;
    }
    document.getElementById('pin-modal').classList.add('hidden');
    if(pinResolvePromise) pinResolvePromise(pin);
});

document.getElementById('btn-cancel-pin').addEventListener('click', () => {
    document.getElementById('pin-modal').classList.add('hidden');
    if(pinResolvePromise) pinResolvePromise(null);
});

async function verifyPin(binId) {
    const enteredPin = await requestPinValidation();
    if (!enteredPin) throw new Error("Action cancelled by user.");

    const registryRef = ref(db, `my-bin/registry/${binId}`);
    const snapshot = await get(registryRef);
    if (!snapshot.exists()) throw new Error("Security data missing for this Bin.");
    
    const dbData = snapshot.val();
    if (dbData.pin !== enteredPin) throw new Error("Incorrect PIN. Access Denied.");
    
    return true; // Authorized
}


// === CORE OPERATIONS ===

// 1. CREATE
document.getElementById('btn-create').addEventListener('click', async () => {
    try {
        const data = getValidJSON('create-json-editor');
        let binName = document.getElementById('create-bin-name').value.trim();
        const pin = document.getElementById('create-bin-pin').value.trim();

        if (!/^\d{4}$/.test(pin)) throw new Error("A 4-digit numeric PIN is strictly required.");
        if (!binName) binName = "Untitled Bin";

        showToast("Publishing Public Bin...", "info");

        // Force ALL bins to be Public
        const headers = getHeaders({
            "X-Bin-Name": binName,
            "X-Bin-Private": "false" 
        });

        const response = await fetch(API_BASE, { method: 'POST', headers, body: JSON.stringify(data) });
        const resData = await response.json();
        if (!response.ok) throw new Error(resData.message || "Failed to create bin");

        const newBinId = resData.metadata.id;

        // Register in Firebase Registry (for List & Auth)
        await set(ref(db, `my-bin/registry/${newBinId}`), {
            name: binName,
            pin: pin,
            createdAt: new Date().toISOString()
        });

        await logAction("CREATE", newBinId, { name: binName });

        // Clean form
        document.getElementById('create-bin-name').value = '';
        document.getElementById('create-bin-pin').value = '';
        document.getElementById('create-json-editor').value = '';

        showToast("Public Bin Created! Switching to Browse...", "success");
        setTimeout(() => document.getElementById('tab-browse').click(), 1500);

    } catch (error) { showToast(error.message, "error"); }
});

// 2. READ (Load into Manage View)
async function loadBinForManage(binId, binName) {
    try {
        showToast("Loading Bin Data...", "info");
        
        // Transition Views
        document.getElementById('bin-list-view').classList.add('hidden');
        document.getElementById('bin-manage-view').classList.remove('hidden');
        
        // Fetch from API
        const response = await fetch(`${API_BASE}/${binId}?meta=false`, { method: 'GET', headers: getHeaders() });
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || "Failed to load");

        // Populate UI
        currentActiveBinId = binId;
        document.getElementById('manage-bin-title').innerText = binName;
        document.getElementById('manage-bin-id').innerText = `ID: ${binId}`;
        document.getElementById('manage-bin-name').value = binName;
        document.getElementById('manage-json-editor').value = JSON.stringify(data, null, 2);

    } catch (error) { 
        showToast(error.message, "error");
        document.getElementById('btn-back-to-list').click();
    }
}

// 3. UPDATE JSON
document.getElementById('btn-update').addEventListener('click', async () => {
    try {
        if(!currentActiveBinId) return;
        const data = getValidJSON('manage-json-editor');
        
        await verifyPin(currentActiveBinId);
        showToast("Updating JSON API...", "info");

        const response = await fetch(`${API_BASE}/${currentActiveBinId}`, {
            method: 'PUT',
            headers: getHeaders({ "X-Bin-Versioning": "false" }),
            body: JSON.stringify(data)
        });

        if (!response.ok) throw new Error((await response.json()).message || "Failed to update bin");
        await logAction("UPDATE", currentActiveBinId, { data });
        showToast("Bin JSON Updated!", "success");
    } catch (error) { showToast(error.message, "error"); }
});

// 4. RENAME BIN
document.getElementById('btn-rename').addEventListener('click', async () => {
    try {
        if(!currentActiveBinId) return;
        const newName = document.getElementById('manage-bin-name').value.trim();
        if (!newName) throw new Error("Name cannot be empty");

        await verifyPin(currentActiveBinId);
        showToast("Renaming Bin API...", "info");

        const response = await fetch(`${API_BASE}/${currentActiveBinId}/meta/name`, {
            method: 'PUT',
            headers: { "X-Master-Key": MASTER_KEY, "X-Bin-Name": newName }
        });

        if (!response.ok) throw new Error((await response.json()).message || "Failed to rename bin");

        // Update Firebase Registry
        await set(ref(db, `my-bin/registry/${currentActiveBinId}/name`), newName);
        await logAction("RENAME", currentActiveBinId, { newName });
        
        document.getElementById('manage-bin-title').innerText = newName;
        showToast("Bin Renamed Successfully!", "success");
    } catch (error) { showToast(error.message, "error"); }
});

// 5. DELETE BIN
document.getElementById('btn-delete').addEventListener('click', async () => {
    try {
        if(!currentActiveBinId) return;
        
        await verifyPin(currentActiveBinId);
        showToast("Deleting from Network...", "info");

        const response = await fetch(`${API_BASE}/${currentActiveBinId}`, {
            method: 'DELETE',
            headers: { "X-Master-Key": MASTER_KEY, "X-Access-Key": ACCESS_KEY }
        });

        if (!response.ok) throw new Error((await response.json()).message || "Failed to delete bin");

        // Delete from Firebase Registry
        await remove(ref(db, `my-bin/registry/${currentActiveBinId}`));
        await logAction("DELETE", currentActiveBinId, null);

        showToast("Bin Permanently Deleted!", "success");
        setTimeout(() => document.getElementById('btn-back-to-list').click(), 1000);
    } catch (error) { showToast(error.message, "error"); }
});