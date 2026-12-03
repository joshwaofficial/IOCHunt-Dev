(function() {
  try {
    var saved = localStorage.getItem('iochunt-theme');
    var isLight = saved === 'light';
    var root = document.documentElement;
    if (isLight) {
      root.classList.add('light');
      root.classList.remove('dark');
      root.style.colorScheme = 'light';
    } else {
      root.classList.add('dark');
      root.classList.remove('light');
      root.style.colorScheme = 'dark';
    }
  } catch (e) {}
})();
