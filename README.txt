POCKETLEDGER UPGRADE — INSTALLATION NOTES

Included:
- index.html
- app.js
- style.css
- manifest.json
- sw.js

IMPORTANT BEFORE REPLACING YOUR LIVE SITE
1. Make a backup of your current Netlify site files.
2. Keep your existing icons folder. It must contain:
   icons/icon-192.png
   icons/icon-512.png
3. Replace the five files in your site's publish folder with the files in this package.
4. Upload the complete publish folder (including the existing icons folder) to Netlify, or deploy it using your usual method.
5. Open the site in your phone's browser while online. Wait for the page to load, then close and reopen the installed app.
6. If the old screen remains, open the site in Chrome, refresh it, then close the PWA completely and reopen it.

DATA SAFETY
- The app keeps the existing IndexedDB database name: PocketLedgerDB.
- The database version remains 2 and the existing object stores are retained.
- Do not clear site storage or uninstall the PWA as a troubleshooting step unless you have exported/backed up your data first.
- IndexedDB data is stored per browser origin and device. Publishing new files to the same Netlify URL should not by itself erase it.
- If you change the Netlify site URL/domain, the browser treats it as a different origin and the old local data will not automatically appear there.

FEATURE NOTES
- Tips & Insights are generated locally from the records in this device.
- Pull-to-refresh is enabled at the top of the page.
- Account cards expand when tapped.
- Account ordering uses drag-and-drop on the Accounts page. This works best with a mouse or a touch device/browser that supports HTML drag events.
- Deleting an account keeps its old activity records, but removes the account and its current balance from the active account list.
- Clear All Data uses a single Yes/No confirmation. It permanently clears all local records and recreates the three default empty accounts.

This package has not been connected to or deployed on your Netlify account. Test it locally first and keep your original files as a rollback copy.
