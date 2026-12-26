// Decides sidebar Search routing: 'home' clears current page, 'restore-page' reveals it behind another tab.
export function resolveSearchButtonAction({ activeTab, hasOpenPage } = {}) {
  if (hasOpenPage) {
    return activeTab === 'search' ? 'home' : 'restore-page';
  }
  return 'home-screen';
}
