// On a narrow screen the site navigation starts folded, so the page text comes first.
(function () {
  var nav = document.querySelector('.sidenav details');
  if (nav && window.matchMedia('(max-width: 900px)').matches) nav.open = false;
})();
