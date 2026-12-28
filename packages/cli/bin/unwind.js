#!/usr/bin/env node
// npm links this file during install, when dist/ doesn't exist yet. So it can't be part of the build.
import '../dist/bin.js';
