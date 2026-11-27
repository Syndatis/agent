# Syndatis Agent website

The project's user guide as a static site: fourteen HTML pages, one stylesheet
(`assets/site.css`), a short navigation script (`assets/nav.js`), the logo and
the screenshots (`assets/img/`, WebP). No build step, framework, web font or
external request. Every link is relative.

## Viewing it

Open `index.html` in a browser. Or serve the folder:

```bash
cd website
python3 -m http.server 8000      # then open http://127.0.0.1:8000/
```

## Editing it

Edit the HTML files directly. The header, the side navigation and the
previous/next links are repeated in every page: when you add, rename or remove
a page or a section heading, update the navigation in each page. Section
headings carry an `id`, which the navigation and cross-page links use.

The colours, radii and shadows follow the app's design tokens in
`packages/desktop/src/index.css`, so the site and the app look alike. Keep each
screenshot under about 400 KB (1440×900 for the desktop, 390×844 for the phone
shell) and give it alt text.

The screenshots come from a demo instance with made-up projects. Before adding
one, make sure it shows no e-mail address, account, real path, host name or
other personal data.

## Publishing on GitHub Pages

`.github/workflows/pages.yml` uploads `website/` as the Pages artifact and
deploys it on every push to `main` that touches `website/`, or when run by
hand. Before the first run, set **Settings → Pages → Source** to **GitHub
Actions**. The job is skipped while the repository is private.
