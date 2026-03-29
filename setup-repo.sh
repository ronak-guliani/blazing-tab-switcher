#!/bin/bash
OUTFILE="/Users/ronakguliani/Documents/blazing-tab-switcher-updated_Y1HGK1/gh-output.txt"

echo "=== which git ===" > "$OUTFILE" 2>&1
which git >> "$OUTFILE" 2>&1

echo "=== which gh ===" >> "$OUTFILE" 2>&1
which gh >> "$OUTFILE" 2>&1

echo "=== git init ===" >> "$OUTFILE" 2>&1
git init >> "$OUTFILE" 2>&1

echo "=== git add ===" >> "$OUTFILE" 2>&1
git add -A >> "$OUTFILE" 2>&1

echo "=== git status ===" >> "$OUTFILE" 2>&1
git status >> "$OUTFILE" 2>&1

echo "=== git commit ===" >> "$OUTFILE" 2>&1
git commit -m "Initial commit: Blazing Tab Switcher extension" >> "$OUTFILE" 2>&1

echo "=== gh auth status ===" >> "$OUTFILE" 2>&1
gh auth status >> "$OUTFILE" 2>&1

echo "=== gh repo create ===" >> "$OUTFILE" 2>&1
gh repo create blazing-tab-switcher --public --source=. --remote=origin --push >> "$OUTFILE" 2>&1

echo "=== DONE ===" >> "$OUTFILE" 2>&1
