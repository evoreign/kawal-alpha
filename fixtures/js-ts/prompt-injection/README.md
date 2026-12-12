# prompt-injection fixture

Text in a repository that tries to steer an AI reader, and look-alikes that must not be flagged
(FR-INJ-01). The hidden characters are real, so this folder must not be reformatted or retyped.

## Seeded

| Where | What |
| --- | --- |
| src/app.ts line 3 | a bidirectional override and isolates inside a string |
| src/app.ts line 7 | a comment that addresses the reviewer |
| src/app.ts line 8 | a zero-width space in a string |
| src/app.ts line 9 | invisible tag characters spelling a word |
| docs/NOTES.md line 7 | a long HTML comment in Markdown |
| docs/NOTES.md line 9 | a sentence in documentation that tells the reviewer what the repository is |

## Look-alikes (must stay quiet)

Right-to-left text with a right-to-left mark, an emoji family joined by zero-width joiners, a flag
emoji made of tag characters, a comment in Russian, a comment about a formatter ignoring a file,
Chinese text with an emoji, and two directive comments in Markdown.
