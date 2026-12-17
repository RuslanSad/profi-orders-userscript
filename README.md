# Profi Orders Userscript

A JavaScript userscript for the Profi.ru back office. It filters tutoring orders by preset subject and exam rules, keeps a local activity log, and can prepare or submit responses using site templates.

## Getting started

Install a userscript manager such as Tampermonkey, then import `profi-orders.user.js`. Open the Profi.ru back office with your own account. Select the order categories you want and start with the journal mode to see which orders match. Configure matching response templates in the back office before using the response workflow.

## How it works

The script reads the page and adds a panel for settings, statistics, and the activity log. Preferences and logs are stored in the browser. Submission mode interacts with the live site and can send real responses. Use the script only with an authorized account and within applicable platform rules. The script depends on the site's interface and may need updates if the site changes.
