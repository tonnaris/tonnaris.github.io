# tonnaris.github.io

Personal resume site of Naris Asawalertsak. It is one page (`index.html`), and the parts you update often live in two small data files.

```
index.html               the page
resume.pdf               the file the "Download resume" button opens (add your own)
data/experience.json     your work experience, newest first
data/events.json         your events and their photos, newest first
images/events/           event photos
```

## Add a new event with photos

1. On GitHub, open the `images/events` folder, click **Add file > Upload files**, drag in your photos and click **Commit changes**.
   Tip: use short names with no spaces, like `2027-iros-1.jpg`. Photos from a phone are fine, but under about 1 MB each loads faster.
2. Open `data/events.json`, click the pencil icon to edit, and paste a new block at the top, right after the first `[`:

```json
  {
    "title": "Name of the event",
    "date": "3 – 5 Mar 2027",
    "place": "City, Country",
    "note": "One short line, for example: Poster presentation.",
    "photos": ["images/events/2027-iros-1.jpg", "images/events/2027-iros-2.jpg"]
  },
```

3. Click **Commit changes**. The site updates in about a minute.

The first photo in the list is the cover photo. Keep the comma after the closing `}` of your new block, because another event follows it.

## Add a new job or update your experience

Open `data/experience.json`, click the pencil icon, and paste a new block at the top, right after the first `[`:

```json
  {
    "dates": "Jan 2027 – Present",
    "title": "Your job title",
    "company": "Company name · City, Country",
    "points": [
      "What you did, in one line",
      "Another result or responsibility"
    ],
    "current": true
  },
```

Then remove the line `"current": true` from your previous job and change its end date.

## If the section disappears

The page shows "Could not load data/…json" when a data file has a small typing error. The usual causes are a missing comma between two blocks, or a missing quote mark. Open the file on GitHub and check the block you just added, or paste it into https://jsonlint.com to find the line.

## Other sections

Skills, education, research, awards and training are in `index.html`, near the bottom inside the `<script>` tag. Each line there is a plain list of text you can edit the same way.

## Knowledge page: add a topic, notes or slides

The Knowledge button opens `knowledge.html`. Its content is in `data/knowledge.json`. Groups hold topics, and each topic has notes and slides.

**Add slides to a topic**

1. In PowerPoint or Google Slides, export your slides as a PDF.
2. On GitHub, open the `knowledge` folder, click **Add file > Upload files**, and upload the PDF, for example `gage-rr.pdf`.
3. In `data/knowledge.json`, set that topic's `"pdf"` to `"knowledge/gage-rr.pdf"`.

You can also show slides as pictures: upload PNG or JPG files and list them in `"images"`, for example `["knowledge/gage-rr-1.png", "knowledge/gage-rr-2.png"]`.

**Add a new topic** by pasting this block inside a group's `"topics": [ ... ]` list:

```json
    {
      "id": "cpk",
      "title": "Process capability (Cpk)",
      "date": "Jan 2027",
      "summary": "One line on what the topic is.",
      "notes": [
        "A normal paragraph.",
        "## A small heading",
        "- A bullet point"
      ],
      "pdf": "knowledge/cpk.pdf",
      "images": [],
      "links": [{ "label": "Useful article", "url": "https://example.com" }]
    },
```

`id` is a short name with no spaces. It becomes the topic's link, for example `tonnaris.github.io/knowledge.html#cpk`.

**Add a new group** by pasting a block like this at the top level of the list:

```json
  {
    "group": "Optics and photonics",
    "about": "One line about this group.",
    "topics": []
  },
```

Note: the site is public, so anyone can read these notes and slides. Don't upload company-confidential training material.
