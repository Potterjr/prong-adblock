# Permission justifications (Chrome Web Store "Privacy practices")

## Single purpose

Block ads, trackers and ad pop-ups on the websites the user visits.

## Permissions

**declarativeNetRequest**
Blocks requests to ad and tracking servers using rules converted from public filter lists
(EasyList, EasyList Thailand, EasyPrivacy) that ship inside the extension, and applies the
user's own filters and "pause on this site" choices.

**storage**
Saves the user's settings on their device: which filter lists are on, sites where blocking
is paused, and filters the user wrote. Nothing is synced or sent anywhere.

**scripting**
Inserts CSS that hides ad frames left on the page, runs the element picker when the user
starts it from the popup, and runs the small bundled scripts ("scriptlets") that remove ad
data from pages such as the YouTube player configuration.

**webNavigation**
Detects new tabs a page opens so ad pop-ups can be closed, and runs the user's own
scriptlets as early as possible when a page starts loading.

**Host permissions (http://\*/\*, https://\*/\*)**
Ads appear on any website, so hiding ad frames, closing ad pop-ups and running scriptlets
must work on the site the user is visiting. The extension does not read, store or transmit
page content or browsing history.

## Remote code

No. All JavaScript is included in the package. Filter lists are converted to rules at
build time and shipped as data; the extension never downloads or evaluates code.

## Data usage

The extension does not collect or transmit any user data. The "report a broken site"
page only opens a pre-filled GitHub issue form in a new tab when the user clicks it; the
user reviews it and decides whether to submit.
