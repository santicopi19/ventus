/**
 * earth - a project to visualize global air data.
 *
 * Copyright (c) 2014 Cameron Beccario
 * The MIT License - http://opensource.org/licenses/MIT
 *
 * https://github.com/cambecc/earth
 */
(function() {
    "use strict";

    var SECOND = 1000;
    var MINUTE = 60 * SECOND;
    var HOUR = 60 * MINUTE;
    var MAX_TASK_TIME = 100;                  // amount of time before a task yields control (millis)
    var MIN_SLEEP_TIME = 25;                  // amount of time a task waits before resuming (millis)
    var MIN_MOVE = 4;                         // slack before a drag operation beings (pixels)
    var MOVE_END_WAIT = 1000;                 // time to wait for a move operation to be considered done (millis)

    var OVERLAY_ALPHA = Math.floor(0.4*255);  // overlay transparency (on scale [0, 255])
    var INTENSITY_SCALE_STEP = 10;            // step size of particle intensity color scale
    var MAX_PARTICLE_AGE = 100;               // max number of frames a particle is drawn before regeneration
    var PARTICLE_LINE_WIDTH = 1.0;            // default line width of a drawn particle
    var currentParticleScale = 1.0;           // current particle scale (controlled by SCALE slider)
    var PARTICLE_MULTIPLIER = 7;              // particle count scalar (completely arbitrary--this values looks nice)
    var PARTICLE_REDUCTION = 0.75;            // reduce particle count to this much of normal for mobile devices
    var FRAME_RATE = 40;                      // desired milliseconds per frame

    var NULL_WIND_VECTOR = [NaN, NaN, null];  // singleton for undefined location outside the vector field [u, v, mag]
    var HOLE_VECTOR = [NaN, NaN, null];       // singleton that signifies a hole in the vector field
    var TRANSPARENT_BLACK = [0, 0, 0, 0];     // singleton 0 rgba
    var REMAINING = "▫▫▫▫▫▫▫▫▫▫▫▫▫▫▫▫▫▫▫▫▫▫";   // glyphs for remaining progress bar
    var COMPLETED = "▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪";   // glyphs for completed progress bar

    var view = µ.view();
    var log = µ.log();
    var currentBlur = 0;

    var HAS_CANVAS_FILTER = "filter" in CanvasRenderingContext2D.prototype;  // not available in Safari

    var TRAIL_BLUR_RATIO = 0.4;               // makes particle blur look about as strong as the overlay's smoothing

    /**
     * @returns {HTMLCanvasElement} the off-screen canvas where particle trails accumulate, matching the view's size.
     */
    var trailCanvas = function() {
        var canvas = document.createElement("canvas");
        return function(size) {
            if (canvas.width !== size.width || canvas.height !== size.height) {
                canvas.width = size.width;
                canvas.height = size.height;
            }
            return canvas;
        };
    }();

    /**
     * Perlin-style spatial smoothing using smoothstep interpolation on a coarse grid.
     * Instead of a Gaussian kernel, downsamples the canvas to a grid with the specified
     * spacing, then upsamples using Perlin's C² smoothstep (6t⁵ - 15t⁴ + 10t³).
     * This preserves structure better than Gaussian blur — the "value noise" approach.
     */
    var currentGridSpacing = 1;  // 1 = no smoothing

    function perlinSmooth(ctx, w, h, spacing) {
        if (spacing <= 1) return;
        var imageData = ctx.getImageData(0, 0, w, h);
        var data = imageData.data;

        // Build coarse grid: average of pixels in each cell
        var cols = Math.floor(w / spacing) + 2;
        var rows = Math.floor(h / spacing) + 2;
        var lastCol = Math.ceil(w / spacing) - 1, lastRow = Math.ceil(h / spacing) - 1;  // last cells with pixels
        var grid = new Float64Array(cols * rows * 4);
        var count = new Uint32Array(cols * rows);

        for (var py = 0; py < h; py++) {
            for (var px = 0; px < w; px++) {
                var gi = Math.floor(px / spacing);
                var gj = Math.floor(py / spacing);
                var idx = (gj * cols + gi) * 4;
                var di = (py * w + px) * 4;
                grid[idx]     += data[di];
                grid[idx + 1] += data[di + 1];
                grid[idx + 2] += data[di + 2];
                grid[idx + 3] += data[di + 3];
                count[gj * cols + gi]++;
            }
        }

        // Average grid cell values
        for (var i = 0; i < cols * rows; i++) {
            var c = count[i] || 1;
            grid[i * 4]     /= c;
            grid[i * 4 + 1] /= c;
            grid[i * 4 + 2] /= c;
            grid[i * 4 + 3] /= c;
        }

        // Perlin's smoothstep: C² continuous, 6t⁵ - 15t⁴ + 10t³
        function smoothstep(t) {
            return t * t * t * (t * (t * 6 - 15) + 10);
        }

        // Bilinear interpolation with smoothstep on fractional position
        for (var py = 0; py < h; py++) {
            for (var px = 0; px < w; px++) {
                // A cell's average belongs to the center of the cell. Using its corner would shift the image.
                var gx = Math.max(0, Math.min((px + 0.5) / spacing - 0.5, lastCol));
                var gy = Math.max(0, Math.min((py + 0.5) / spacing - 0.5, lastRow));
                var ix = Math.min(Math.floor(gx), Math.max(0, lastCol - 1));
                var iy = Math.min(Math.floor(gy), Math.max(0, lastRow - 1));
                var fx = smoothstep(gx - ix);
                var fy = smoothstep(gy - iy);

                var i00 = (iy * cols + ix) * 4;
                var i10 = (iy * cols + ix + 1) * 4;
                var i01 = ((iy + 1) * cols + ix) * 4;
                var i11 = ((iy + 1) * cols + ix + 1) * 4;

                var out = (py * w + px) * 4;
                for (var ch = 0; ch < 4; ch++) {
                    var v00 = grid[i00 + ch];
                    var v10 = grid[i10 + ch];
                    var v01 = grid[i01 + ch];
                    var v11 = grid[i11 + ch];
                    var top = v00 + fx * (v10 - v00);
                    var bot = v01 + fx * (v11 - v01);
                    data[out + ch] = Math.round(top + fy * (bot - top));
                }
            }
        }

        ctx.putImageData(imageData, 0, 0);
    }

    /**
     * An object to display various types of messages to the user.
     */
    var report = function() {
        var s = d3.select("#status"), p = d3.select("#progress"), total = REMAINING.length;
        return {
            status: function(msg) {
                return s.classed("bad") ? s : s.text(msg);  // errors are sticky until reset
            },
            error: function(err) {
                var msg = err.status ? err.status + " " + err.message : err;
                switch (err.status) {
                    case -1: msg = "Server Down"; break;
                    case 404: msg = "No Data"; break;
                }
                log.error(err);
                return s.classed("bad", true).text(msg);
            },
            reset: function() {
                return s.classed("bad", false).text("");
            },
            progress: function(amount) {  // amount of progress to report in the range [0, 1]
                if (0 <= amount && amount < 1) {
                    var i = Math.ceil(amount * total);
                    var bar = COMPLETED.substr(0, i) + REMAINING.substr(0, total - i);
                    return p.classed("invisible", false).text(bar);
                }
                return p.classed("invisible", true).text("");  // progress complete
            }
        };
    }();

    function newAgent() {
        return µ.newAgent().on({"reject": report.error, "fail": report.error});
    }

    // Construct the page's main internal components:

    var configuration =
        µ.buildConfiguration(globes, products.overlayTypes);  // holds the page's current configuration settings
    var inputController = buildInputController();             // interprets drag/zoom operations
    var meshAgent = newAgent();      // map data for the earth
    var globeAgent = newAgent();     // the model of the globe
    var gridAgent = newAgent();      // the grid of weather data
    var rendererAgent = newAgent();  // the globe SVG renderer
    var fieldAgent = newAgent();     // the interpolated wind vector field
    var animatorAgent = newAgent();  // the wind animator
    var overlayAgent = newAgent();   // color overlay over the animation

    /**
     * The input controller is an object that translates move operations (drag and/or zoom) into mutations of the
     * current globe's projection, and emits events so other page components can react to these move operations.
     *
     * D3's built-in Zoom behavior is used to bind to the document's drag/zoom events, and the input controller
     * interprets D3's events as move operations on the globe. This method is complicated due to the complex
     * event behavior that occurs during drag and zoom.
     *
     * D3 move operations usually occur as "zoomstart" -> ("zoom")* -> "zoomend" event chain. During "zoom" events
     * the scale and mouse may change, implying a zoom or drag operation accordingly. These operations are quite
     * noisy. What should otherwise be one smooth continuous zoom is usually comprised of several "zoomstart" ->
     * "zoom" -> "zoomend" event chains. A debouncer is used to eliminate the noise by waiting a short period of
     * time to ensure the user has finished the move operation.
     *
     * The "zoom" events may not occur; a simple click operation occurs as: "zoomstart" -> "zoomend". There is
     * additional logic for other corner cases, such as spurious drags which move the globe just a few pixels
     * (most likely unintentional), and the tendency for some touch devices to issue events out of order:
     * "zoom" -> "zoomstart" -> "zoomend".
     *
     * This object emits clean "moveStart" -> ("move")* -> "moveEnd" events for move operations, and "click" events
     * for normal clicks. Spurious moves emit no events.
     */
    function buildInputController() {
        var globe, op = null;

        /**
         * @returns {Object} an object to represent the state for one move operation.
         */
        function newOp(startMouse, startScale) {
            return {
                type: "click",  // initially assumed to be a click operation
                startMouse: startMouse,
                startScale: startScale,
                manipulator: globe.manipulator(startMouse, startScale)
            };
        }

        var zoom = d3.behavior.zoom()
            .on("zoomstart", function() {
                op = op || newOp(d3.mouse(this), zoom.scale());  // a new operation begins
            })
            .on("zoom", function() {
                var currentMouse = d3.mouse(this), currentScale = d3.event.scale;
                op = op || newOp(currentMouse, 1);  // Fix bug on some browsers where zoomstart fires out of order.
                if (op.type === "click" || op.type === "spurious") {
                    var distanceMoved = µ.distance(currentMouse, op.startMouse);
                    if (currentScale === op.startScale && distanceMoved < MIN_MOVE) {
                        // to reduce annoyance, ignore op if mouse has barely moved and no zoom is occurring
                        op.type = distanceMoved > 0 ? "click" : "spurious";
                        return;
                    }
                    dispatch.trigger("moveStart");
                    op.type = "drag";
                }
                if (currentScale != op.startScale) {
                    op.type = "zoom";  // whenever a scale change is detected, (stickily) switch to a zoom operation
                }

                // when zooming, ignore whatever the mouse is doing--really cleans up behavior on touch devices
                op.manipulator.move(op.type === "zoom" ? null : currentMouse, currentScale);
                dispatch.trigger("move");
            })
            .on("zoomend", function() {
                op.manipulator.end();
                if (op.type === "click") {
                    dispatch.trigger("click", op.startMouse, globe.projection.invert(op.startMouse) || []);
                }
                else if (op.type !== "spurious") {
                    signalEnd();
                }
                op = null;  // the drag/zoom/click operation is over
            });

        var signalEnd = _.debounce(function() {
            if (!op || op.type !== "drag" && op.type !== "zoom") {
                configuration.save({orientation: globe.orientation()}, {source: "moveEnd"});
                dispatch.trigger("moveEnd");
            }
        }, MOVE_END_WAIT);  // wait for a bit to decide if user has stopped moving the globe

        d3.select("#display").call(zoom);

        function reorient() {
            var options = arguments[3] || {};
            if (!globe || options.source === "moveEnd") {
                // reorientation occurred because the user just finished a move operation, so globe is already
                // oriented correctly.
                return;
            }
            dispatch.trigger("moveStart");
            globe.orientation(configuration.get("orientation"), view);
            zoom.scale(globe.projection.scale());
            dispatch.trigger("moveEnd");
        }

        var dispatch = _.extend({
            globe: function(_) {
                if (_) {
                    globe = _;
                    zoom.scaleExtent(globe.scaleExtent());
                    reorient();
                }
                return _ ? this : globe;
            }
        }, Backbone.Events);
        return dispatch.listenTo(configuration, "change:orientation", reorient);
    }

    /**
     * @param resource the GeoJSON resource's URL
     * @returns {Object} a promise for GeoJSON topology features: {boundaryLo:, boundaryHi:}
     */
    function buildMesh(resource) {
        var cancel = this.cancel;
        report.status("Downloading...");
        return µ.loadJson(resource).then(function(topo) {
            if (cancel.requested) return null;
            log.time("building meshes");
            var o = topo.objects;
            var coastLo = topojson.feature(topo, µ.isMobile() ? o.coastline_tiny : o.coastline_110m);
            var coastHi = topojson.feature(topo, µ.isMobile() ? o.coastline_110m : o.coastline_50m);
            var lakesLo = topojson.feature(topo, µ.isMobile() ? o.lakes_tiny : o.lakes_110m);
            var lakesHi = topojson.feature(topo, µ.isMobile() ? o.lakes_110m : o.lakes_50m);
            log.timeEnd("building meshes");
            return {
                coastLo: coastLo,
                coastHi: coastHi,
                lakesLo: lakesLo,
                lakesHi: lakesHi
            };
        });
    }

    /**
     * @param {String} projectionName the desired projection's name.
     * @returns {Object} a promise for a globe object.
     */
    function buildGlobe(projectionName) {
        var builder = globes.get(projectionName);
        if (!builder) {
            return when.reject("Unknown projection: " + projectionName);
        }
        return when(builder(view));
    }

    // Some hacky stuff to ensure only one download can be in progress at a time.
    var downloadsInProgress = 0;

    function buildGrids() {
        report.status("Downloading...");
        log.time("build grids");
        // UNDONE: upon failure to load a product, the unloaded product should still be stored in the agent.
        //         this allows us to use the product for navigation and other state.
        var cancel = this.cancel;
        downloadsInProgress++;
        var loaded = when.map(products.productsFor(configuration.attributes), function(product) {
            return product.load(cancel);
        });
        return when.all(loaded).then(function(products) {
            log.time("build grids");
            return {primaryGrid: products[0], overlayGrid: products[1] || products[0]};
        }).ensure(function() {
            downloadsInProgress--;
        });
    }

    function buildRenderer(mesh, globe) {
        if (!mesh || !globe) return null;

        report.status("Rendering Globe...");
        log.time("rendering map");

        // UNDONE: better way to do the following?
        var dispatch = _.clone(Backbone.Events);
        if (rendererAgent._previous) {
            rendererAgent._previous.stopListening();
        }
        rendererAgent._previous = dispatch;

        // First clear map and foreground svg contents.
        µ.removeChildren(d3.select("#map").node());
        µ.removeChildren(d3.select("#foreground").node());
        // Create new map svg elements.
        globe.defineMap(d3.select("#map"), d3.select("#foreground"));

        var path = d3.geo.path().projection(globe.projection).pointRadius(7);
        var coastline = d3.select(".coastline");
        var lakes = d3.select(".lakes");
        d3.selectAll("path").attr("d", path);  // do an initial draw -- fixes issue with safari

        function drawLocationMark(point, coord) {
            // show the location on the map if defined
            if (fieldAgent.value() && !fieldAgent.value().isInsideBoundary(point[0], point[1])) {
                // UNDONE: Sometimes this is invoked on an old, released field, because new one has not been
                //         built yet, causing the mark to not get drawn.
                return;  // outside the field boundary, so ignore.
            }
            if (coord && _.isFinite(coord[0]) && _.isFinite(coord[1])) {
                var mark = d3.select(".location-mark");
                if (!mark.node()) {
                    mark = d3.select("#foreground").append("path").attr("class", "location-mark");
                }
                mark.datum({type: "Point", coordinates: coord}).attr("d", path);
            }
        }

        // Draw the location mark if one is currently visible.
        if (activeLocation.point && activeLocation.coord) {
            drawLocationMark(activeLocation.point, activeLocation.coord);
        }

        // Throttled draw method helps with slow devices that would get overwhelmed by too many redraw events.
        var REDRAW_WAIT = 5;  // milliseconds
        var doDraw_throttled = _.throttle(doDraw, REDRAW_WAIT, {leading: false});

        function doDraw() {
            d3.selectAll("path").attr("d", path);
            rendererAgent.trigger("redraw");
            doDraw_throttled = _.throttle(doDraw, REDRAW_WAIT, {leading: false});
        }

        // Attach to map rendering events on input controller.
        dispatch.listenTo(
            inputController, {
                moveStart: function() {
                    coastline.datum(mesh.coastLo);
                    lakes.datum(mesh.lakesLo);
                    rendererAgent.trigger("start");
                },
                move: function() {
                    doDraw_throttled();
                },
                moveEnd: function() {
                    coastline.datum(mesh.coastHi);
                    lakes.datum(mesh.lakesHi);
                    d3.selectAll("path").attr("d", path);
                    rendererAgent.trigger("render");
                },
                click: drawLocationMark
            });

        // Finally, inject the globe model into the input controller. Do it on the next event turn to ensure
        // renderer is fully set up before events start flowing.
        when(true).then(function() {
            inputController.globe(globe);
        });

        log.timeEnd("rendering map");
        return "ready";
    }

    function createMask(globe) {
        if (!globe) return null;

        log.time("render mask");

        // Create a detached canvas, ask the model to define the mask polygon, then fill with an opaque color.
        var width = view.width, height = view.height;
        var canvas = d3.select(document.createElement("canvas")).attr("width", width).attr("height", height).node();
        var context = globe.defineMask(canvas.getContext("2d"));
        context.fillStyle = "rgba(255, 0, 0, 1)";
        context.fill();
        // d3.select("#display").node().appendChild(canvas);  // make mask visible for debugging

        var imageData = context.getImageData(0, 0, width, height);
        var data = imageData.data;  // layout: [r, g, b, a, r, g, b, a, ...]
        log.timeEnd("render mask");
        return {
            imageData: imageData,
            isVisible: function(x, y) {
                var i = (y * width + x) * 4;
                return data[i + 3] > 0;  // non-zero alpha means pixel is visible
            },
            set: function(x, y, rgba) {
                var i = (y * width + x) * 4;
                data[i    ] = rgba[0];
                data[i + 1] = rgba[1];
                data[i + 2] = rgba[2];
                data[i + 3] = rgba[3];
                return this;
            }
        };
    }

    function createField(columns, bounds, mask) {

        /**
         * @returns {Array} wind vector [u, v, magnitude] at the point (x, y), or [NaN, NaN, null] if wind
         *          is undefined at that point.
         */
        function field(x, y) {
            var column = columns[Math.round(x)];
            return column && column[Math.round(y)] || NULL_WIND_VECTOR;
        }

        /**
         * @returns {boolean} true if the field is valid at the point (x, y)
         */
        field.isDefined = function(x, y) {
            return field(x, y)[2] !== null;
        };

        /**
         * @returns {boolean} true if the point (x, y) lies inside the outer boundary of the vector field, even if
         *          the vector field has a hole (is undefined) at that point, such as at an island in a field of
         *          ocean currents.
         */
        field.isInsideBoundary = function(x, y) {
            return field(x, y) !== NULL_WIND_VECTOR;
        };

        // Frees the massive "columns" array for GC. Without this, the array is leaked (in Chrome) each time a new
        // field is interpolated because the field closure's context is leaked, for reasons that defy explanation.
        field.release = function() {
            columns = [];
        };

        field.randomize = function(o) {  // UNDONE: this method is terrible
            var x, y;
            var safetyNet = 0;
            do {
                x = Math.round(_.random(bounds.x, bounds.xMax));
                y = Math.round(_.random(bounds.y, bounds.yMax));
            } while (!field.isDefined(x, y) && safetyNet++ < 30);
            o.x = x;
            o.y = y;
            return o;
        };

        field.overlay = mask.imageData;

        return field;
    }

    /**
     * Calculate distortion of the wind vector caused by the shape of the projection at point (x, y). The wind
     * vector is modified in place and returned by this function.
     */
    function distort(projection, λ, φ, x, y, scale, wind) {
        var u = wind[0] * scale;
        var v = wind[1] * scale;
        var d = µ.distortion(projection, λ, φ, x, y);

        // Scale distortion vectors by u and v, then add.
        wind[0] = d[0] * u + d[2] * v;
        wind[1] = d[1] * u + d[3] * v;
        return wind;
    }

    function interpolateField(globe, grids) {
        if (!globe || !grids) return null;

        var mask = createMask(globe);
        var primaryGrid = grids.primaryGrid;
        var overlayGrid = grids.overlayGrid;

        log.time("interpolating field");
        var d = when.defer(), cancel = this.cancel;

        var projection = globe.projection;
        var bounds = globe.bounds(view);
        // How fast particles move on the screen (arbitrary value chosen for aesthetics).
        var mapHeight = globe.visibleHeight ? globe.visibleHeight(view) : bounds.height;
        var velocityScale = mapHeight * primaryGrid.particles.velocityScale;

        var columns = [];
        var point = [];
        var x = bounds.x;
        var interpolate = primaryGrid.interpolate;
        var overlayInterpolate = overlayGrid.interpolate;
        var hasDistinctOverlay = primaryGrid !== overlayGrid;
        var scale = overlayGrid.scale;

        function interpolateColumn(x) {
            var column = [];
            for (var y = bounds.y; y <= bounds.yMax; y += 2) {
                if (mask.isVisible(x, y)) {
                    point[0] = x; point[1] = y;
                    var coord = projection.invert(point);
                    var color = TRANSPARENT_BLACK;
                    var wind = null;
                    if (coord) {
                        var λ = coord[0], φ = coord[1];
                        if (isFinite(λ)) {
                            wind = interpolate(λ, φ);
                            var scalar = null;
                            if (wind) {
                                wind = distort(projection, λ, φ, x, y, velocityScale, wind);
                                scalar = wind[2];
                            }
                            if (hasDistinctOverlay) {
                                scalar = overlayInterpolate(λ, φ);
                            }
                            if (µ.isValue(scalar)) {
                                color = scale.gradient(scalar, OVERLAY_ALPHA);
                            }
                        }
                    }
                    column[y+1] = column[y] = wind || HOLE_VECTOR;
                    mask.set(x, y, color).set(x+1, y, color).set(x, y+1, color).set(x+1, y+1, color);
                }
            }
            columns[x+1] = columns[x] = column;
        }

        report.status("");

        (function batchInterpolate() {
            try {
                if (!cancel.requested) {
                    var start = Date.now();
                    while (x < bounds.xMax) {
                        interpolateColumn(x);
                        x += 2;
                        if ((Date.now() - start) > MAX_TASK_TIME) {
                            // Interpolation is taking too long. Schedule the next batch for later and yield.
                            report.progress((x - bounds.x) / (bounds.xMax - bounds.x));
                            setTimeout(batchInterpolate, MIN_SLEEP_TIME);
                            return;
                        }
                    }
                }
                d.resolve(createField(columns, bounds, mask));
            }
            catch (e) {
                d.reject(e);
            }
            report.progress(1);  // 100% complete
            log.timeEnd("interpolating field");
        })();

        return d.promise;
    }

    function animate(globe, field, grids) {
        if (!globe || !field || !grids) return;

        var cancel = this.cancel;
        var bounds = globe.bounds(view);
        // maxIntensity is the velocity at which particle color intensity is maximum
        var colorStyles = µ.windIntensityColorScale(INTENSITY_SCALE_STEP, grids.primaryGrid.particles.maxIntensity);
        var buckets = colorStyles.map(function() { return []; });
        var particleCount = Math.round(bounds.width * PARTICLE_MULTIPLIER);
        if (µ.isMobile()) {
            particleCount *= PARTICLE_REDUCTION;
        }
        var fadeFillStyle = µ.isFF() ? "rgba(0, 0, 0, 0.95)" : "rgba(0, 0, 0, 0.97)";  // FF Mac alpha behaves oddly

        log.debug("particle count: " + particleCount);
        // Reuse particles when only zoom changed (grid data is the same object)
        if (animate._prevParticles && animate._prevGrids === grids && animate._prevCount === particleCount) {
            // Same weather data, different view → keep particles, just re-evolve
            var particles = animate._prevParticles;
            // Reset age for particles that expired during the animation halt
            for (var i = 0; i < particles.length; i++) {
                if (particles[i].age > MAX_PARTICLE_AGE) {
                    field.randomize(particles[i]).age = Math.floor(particles[i].age / 2);
                }
            }
        } else {
            // New weather data → create fresh particles
            var particles = [];
            for (var i = 0; i < particleCount; i++) {
                particles.push(field.randomize({age: _.random(0, MAX_PARTICLE_AGE)}));
            }
        }
        animate._prevParticles = particles;
        animate._prevGrids = grids;
        animate._prevCount = particleCount;

        function evolve() {
            buckets.forEach(function(bucket) { bucket.length = 0; });
            particles.forEach(function(particle) {
                if (particle.age > MAX_PARTICLE_AGE) {
                    field.randomize(particle).age = 0;
                }
                var x = particle.x;
                var y = particle.y;
                var v = field(x, y);  // vector at current position
                var m = v[2];
                if (m === null) {
                    particle.age = MAX_PARTICLE_AGE;  // particle has escaped the grid, never to return...
                }
                else {
                    var xt = x + v[0];
                    var yt = y + v[1];
                    if (field.isDefined(xt, yt)) {
                        // Path from (x,y) to (xt,yt) is visible, so add this particle to the appropriate draw bucket.
                        particle.xt = xt;
                        particle.yt = yt;
                        buckets[colorStyles.indexFor(m)].push(particle);
                    }
                    else {
                        // Particle isn't visible, but it still moves through the field.
                        particle.x = xt;
                        particle.y = yt;
                    }
                }
                particle.age += 1;
            });
        }

        // Trails accumulate on their own canvas, always sharp. Each frame is then copied to the screen, where blur is
        // applied. This way blur never feeds back into the trails, which would make them flicker and drift.
        var g = trailCanvas(view).getContext("2d");
        var screen = d3.select("#animation").node().getContext("2d");
        g.fillStyle = fadeFillStyle;

        function draw() {
            // Fade existing particle trails.
            var prev = g.globalCompositeOperation;
            g.globalCompositeOperation = "destination-in";
            g.fillRect(bounds.x, bounds.y, bounds.width, bounds.height);
            g.globalCompositeOperation = prev;

            // Draw new particle trails. Line width is read every frame so the SCALE slider responds immediately.
            g.lineWidth = currentParticleScale;
            buckets.forEach(function(bucket, i) {
                if (bucket.length > 0) {
                    g.beginPath();
                    g.strokeStyle = colorStyles[i];
                    bucket.forEach(function(particle) {
                        g.moveTo(particle.x, particle.y);
                        g.lineTo(particle.xt, particle.yt);
                        particle.x = particle.xt;
                        particle.y = particle.yt;
                    });
                    g.stroke();
                }
            });

            // Show the result.
            var width = screen.canvas.width, height = screen.canvas.height;
            screen.clearRect(0, 0, width, height);
            if (currentBlur > 0 && HAS_CANVAS_FILTER) {
                screen.filter = "blur(" + currentBlur * TRAIL_BLUR_RATIO + "px)";
                screen.drawImage(g.canvas, 0, 0);
                screen.filter = "none";
            }
            else {
                screen.drawImage(g.canvas, 0, 0);
                perlinSmooth(screen, width, height, currentGridSpacing);
            }
        }

        (function frame() {
            try {
                if (cancel.requested) {
                    field.release();
                    return;
                }
                evolve();
                draw();
                setTimeout(frame, FRAME_RATE);
            }
            catch (e) {
                report.error(e);
            }
        })();
    }

    function drawGridPoints(ctx, grid, globe) {
        if (!grid || !globe || !configuration.get("showGridPoints")) return;

        ctx.fillStyle = "rgba(255, 255, 255, 1)";
        // Use the clipping behavior of a projection stream to quickly draw visible points.
        var stream = globe.projection.stream({
            point: function(x, y) {
                ctx.fillRect(Math.round(x), Math.round(y), 1, 1);
            }
        });
        grid.forEachPoint(function(λ, φ, d) {
            if (µ.isValue(d)) {
                stream.point(λ, φ);
            }
        });
    }

    function drawOverlay(field, overlayType) {
        if (!field) return;

        var ctx = d3.select("#overlay").node().getContext("2d"), grid = (gridAgent.value() || {}).overlayGrid;

    µ.clearCanvas(d3.select("#overlay").node());
    var scaleCanvas = d3.select("#scale").node();
    if (scaleCanvas) µ.clearCanvas(scaleCanvas);
    if (overlayType) {
            if (overlayType !== "off") {
                ctx.putImageData(field.overlay, 0, 0);
                perlinSmooth(ctx, ctx.canvas.width, ctx.canvas.height, currentGridSpacing);
            }
            drawGridPoints(ctx, grid, globeAgent.value());
        }

        if (grid) {
            // Draw color bar for reference.
            var colorBar = d3.select("#scale"), c = colorBar.node();
            if (c) {
                var scale = grid.scale, bounds = scale.bounds;
                var g = c.getContext("2d"), n = c.width - 1;
                for (var i = 0; i <= n; i++) {
                    var rgb = scale.gradient(µ.spread(i / n, bounds[0], bounds[1]), 1);
                    g.fillStyle = "rgb(" + rgb[0] + "," + rgb[1] + "," + rgb[2] + ")";
                    g.fillRect(i, 0, 1, c.height);
                }
                // Show tooltip on hover.
                colorBar.on("mousemove", function() {
                    var x = d3.mouse(this)[0];
                    var pct = µ.clamp((Math.round(x) - 2) / (n - 2), 0, 1);
                    var value = µ.spread(pct, bounds[0], bounds[1]);
                    var elementId = grid.type === "wind" ? "#location-wind-units" : "#location-value-units";
                    var units = createUnitToggle(elementId, grid).value();
                    colorBar.attr("title", µ.formatScalar(value, units) + " " + units.label);
                });
            }
        }
    }

    /**
     * Extract the date the grids are valid, or the current date if no grid is available.
     * UNDONE: if the grids hold unloaded products, then the date can be extracted from them.
     *         This function would simplify nicely.
     */
    function validityDate(grids) {
        // When the active layer is considered "current", use its time as now, otherwise use current time as
        // now (but rounded down to the nearest three-hour block).
        var THREE_HOURS = 3 * HOUR;
        var now = grids ? grids.primaryGrid.date.getTime() : Math.floor(Date.now() / THREE_HOURS) * THREE_HOURS;
        var parts = configuration.get("date").split("/");  // yyyy/mm/dd or "current"
        var hhmm = configuration.get("hour");
        return parts.length > 1 ?
            Date.UTC(+parts[0], parts[1] - 1, +parts[2], +hhmm.substring(0, 2)) :
            parts[0] === "current" ? now : null;
    }

    /**
     * Display the grid's validity date in the menu. Allow toggling between local and UTC time.
     */
    function showDate(grids) {
        var el = d3.select("#data-date").node();
        if (!el) return;
        var date = new Date(validityDate(grids)), isLocal = d3.select("#data-date").classed("local");
        var formatted = isLocal ? µ.toLocalISO(date) : µ.toUTCISO(date);
        d3.select("#data-date").text(formatted + " " + (isLocal ? "Local" : "UTC"));
        d3.select("#toggle-zone").text("⇄ " + (isLocal ? "UTC" : "Local"));
    }

    /**
     * Display the grids' types in the menu.
     */
    function showGridDetails(grids) {
        showDate(grids);
        var layerEl = d3.select("#data-layer").node();
        if (!layerEl) return;
        var description = "", center = "";
        if (grids) {
            var langCode = d3.select("body").attr("data-lang") || "en";
            var pd = grids.primaryGrid.description(langCode), od = grids.overlayGrid.description(langCode);
            description = od.name + od.qualifier;
            if (grids.primaryGrid !== grids.overlayGrid) {
                // Combine both grid descriptions together with a " + " if their qualifiers are the same.
                description = (pd.qualifier === od.qualifier ? pd.name : pd.name + pd.qualifier) + " + " + description;
            }
            center = grids.overlayGrid.source;
        }
        d3.select("#data-layer").text(description);
        d3.select("#data-center").text(center);
    }

    /**
     * Constructs a toggler for the specified product's units, storing the toggle state on the element having
     * the specified id. For example, given a product having units ["m/s", "mph"], the object returned by this
     * method sets the element's "data-index" attribute to 0 for m/s and 1 for mph. Calling value() returns the
     * currently active units object. Calling next() increments the index.
     */
    function createUnitToggle(id, product) {
        var units = product.units, size = units.length;
        var index = +(d3.select(id).attr("data-index") || 0) % size;
        return {
            value: function() {
                return units[index];
            },
            next: function() {
                d3.select(id).attr("data-index", index = ((index + 1) % size));
            }
        };
    }

    /**
     * Display the specified wind value. Allow toggling between the different types of wind units.
     */
    function showWindAtLocation(wind, product) {
        var unitToggle = createUnitToggle("#location-wind-units", product), units = unitToggle.value();
        d3.select("#location-wind").text(µ.formatVector(wind, units));
        d3.select("#location-wind-units").text(units.label).on("click", function() {
            unitToggle.next();
            showWindAtLocation(wind, product);
        });
    }

    /**
     * Display the specified overlay value. Allow toggling between the different types of supported units.
     */
    function showOverlayValueAtLocation(value, product) {
        var unitToggle = createUnitToggle("#location-value-units", product), units = unitToggle.value();
        d3.select("#location-value").text(µ.formatScalar(value, units));
        d3.select("#location-value-units").text(units.label).on("click", function() {
            unitToggle.next();
            showOverlayValueAtLocation(value, product);
        });
    }

    // Stores the point and coordinate of the currently visible location. This is used to update the location
    // details when the field changes.
    var activeLocation = {};

    /**
     * Display a local data callout at the given [x, y] point and its corresponding [lon, lat] coordinates.
     * The location may not be valid, in which case no callout is displayed. Display location data for both
     * the primary grid and overlay grid, performing interpolation when necessary.
     */
    function showLocationDetails(point, coord) {
        point = point || [];
        coord = coord || [];
        var grids = gridAgent.value(), field = fieldAgent.value(), λ = coord[0], φ = coord[1];
        if (!field || !field.isInsideBoundary(point[0], point[1])) {
            return;
        }

        clearLocationDetails(false);  // clean the slate
        activeLocation = {point: point, coord: coord};  // remember where the current location is

        if (_.isFinite(λ) && _.isFinite(φ)) {
            d3.select("#location-coord").text(µ.formatCoordinates(λ, φ));
            d3.select("#location-close").classed("invisible", false);
        }

        if (field.isDefined(point[0], point[1]) && grids) {
            var wind = grids.primaryGrid.interpolate(λ, φ);
            if (µ.isValue(wind)) {
                showWindAtLocation(wind, grids.primaryGrid);
            }
            if (grids.overlayGrid !== grids.primaryGrid) {
                var value = grids.overlayGrid.interpolate(λ, φ);
                if (µ.isValue(value)) {
                    showOverlayValueAtLocation(value, grids.overlayGrid);
                }
            }
        }
    }

    function updateLocationDetails() {
        showLocationDetails(activeLocation.point, activeLocation.coord);
    }

    function clearLocationDetails(clearEverything) {
        d3.select("#location-coord").text("");
        d3.select("#location-close").classed("invisible", true);
        d3.select("#location-wind").text("");
        d3.select("#location-wind-units").text("");
        d3.select("#location-value").text("");
        d3.select("#location-value-units").text("");
        if (clearEverything) {
            activeLocation = {};
            d3.select(".location-mark").remove();
        }
    }

    function stopCurrentAnimation(alsoClearCanvas) {
        animatorAgent.cancel();
        if (alsoClearCanvas) {
            µ.clearCanvas(d3.select("#animation").node());
            µ.clearCanvas(trailCanvas(view));
        }
    }

    /**
     * Registers a click event handler for the specified DOM element which modifies the configuration to have
     * the attributes represented by newAttr. An event listener is also registered for configuration change events,
     * so when a change occurs the button becomes highlighted (i.e., class ".highlighted" is assigned or removed) if
     * the configuration matches the attributes for this button. The set of attributes used for the matching is taken
     * from newAttr, unless a custom set of keys is provided.
     */
    function bindButtonToConfiguration(elementId, newAttr, keys) {
        keys = keys || _.keys(newAttr);
        d3.select(elementId).on("click", function() {
            if (d3.select(elementId).classed("disabled")) return;
            configuration.save(newAttr);
        });
        configuration.on("change", function(model) {
            var attr = model.attributes;
            d3.select(elementId).classed("highlighted", _.isEqual(_.pick(attr, keys), _.pick(newAttr, keys)));
        });
    }

    /**
     * Registers all event handlers to bind components and page elements together. There must be a cleaner
     * way to accomplish this...
     */
    function init() {
        report.status("Initializing...");

        d3.selectAll(".fill-screen").attr("width", view.width).attr("height", view.height);

        d3.select("#show-menu").on("click", function() {
            if (µ.isEmbeddedInIFrame()) {
                window.open(window.location.href, "_blank");
            }
            else {
                d3.select("#menu").classed("invisible", !d3.select("#menu").classed("invisible"));
            }
        });

        if (µ.isFF()) {
            // Workaround FF performance issue of slow click behavior on map having thick coastlines.
            d3.select("#display").classed("firefox", true);
        }

        // Tweak document to distinguish CSS styling between touch and non-touch environments. Hacky hack.
        if ("ontouchstart" in document.documentElement) {
            d3.select(document).on("touchstart", function() {});  // this hack enables :active pseudoclass
        }
        else {
            d3.select(document.documentElement).classed("no-touch", true);  // to filter styles problematic for touch
        }

        // Bind configuration to URL bar changes.
        d3.select(window).on("hashchange", function() {
            log.debug("hashchange");
            configuration.fetch({trigger: "hashchange"});
        });

        configuration.on("change", report.reset);

        meshAgent.listenTo(configuration, "change:topology", function(context, attr) {
            meshAgent.submit(buildMesh, attr);
        });

        globeAgent.listenTo(configuration, "change:projection", function(source, attr) {
            globeAgent.submit(buildGlobe, attr);
        });

        gridAgent.listenTo(configuration, "change", function() {
            var changed = _.keys(configuration.changedAttributes()), rebuildRequired = false;

            // Build a new grid if any layer-related attributes have changed.
            if (_.intersection(changed, ["date", "hour", "param", "surface", "level"]).length > 0) {
                rebuildRequired = true;
            }
            // Build a new grid if the new overlay type is different from the current one.
            var overlayType = configuration.get("overlayType") || "default";
            if (_.indexOf(changed, "overlayType") >= 0 && overlayType !== "off") {
                var grids = (gridAgent.value() || {}), primary = grids.primaryGrid, overlay = grids.overlayGrid;
                if (!overlay) {
                    // Do a rebuild if we have no overlay grid.
                    rebuildRequired = true;
                }
                else if (overlay.type !== overlayType && !(overlayType === "default" && primary === overlay)) {
                    // Do a rebuild if the types are different.
                    rebuildRequired = true;
                }
            }

            if (rebuildRequired) {
                gridAgent.submit(buildGrids);
            }
        });
        gridAgent.on("submit", function() {
            showGridDetails(null);
        });
        gridAgent.on("update", function(grids) {
            showGridDetails(grids);
        });
        if (d3.select("#toggle-zone").node()) {
            d3.select("#toggle-zone").on("click", function() {
                d3.select("#data-date").classed("local", !d3.select("#data-date").classed("local"));
                showDate(gridAgent.cancel.requested ? null : gridAgent.value());
            });
        }

        function startRendering() {
            rendererAgent.submit(buildRenderer, meshAgent.value(), globeAgent.value());
        }
        rendererAgent.listenTo(meshAgent, "update", startRendering);
        rendererAgent.listenTo(globeAgent, "update", startRendering);

        function startInterpolation() {
            fieldAgent.submit(interpolateField, globeAgent.value(), gridAgent.value());
        }
        function cancelInterpolation() {
            fieldAgent.cancel();
        }
        fieldAgent.listenTo(gridAgent, "update", startInterpolation);
        fieldAgent.listenTo(rendererAgent, "render", startInterpolation);
        fieldAgent.listenTo(rendererAgent, "start", cancelInterpolation);
        fieldAgent.listenTo(rendererAgent, "redraw", cancelInterpolation);

        animatorAgent.listenTo(fieldAgent, "update", function(field) {
            animatorAgent.submit(animate, globeAgent.value(), field, gridAgent.value());
        });
        animatorAgent.listenTo(rendererAgent, "start", stopCurrentAnimation.bind(null, true));
        animatorAgent.listenTo(gridAgent, "submit", stopCurrentAnimation.bind(null, false));
        animatorAgent.listenTo(fieldAgent, "submit", stopCurrentAnimation.bind(null, false));

        overlayAgent.listenTo(fieldAgent, "update", function() {
            overlayAgent.submit(drawOverlay, fieldAgent.value(), configuration.get("overlayType"));
        });
        overlayAgent.listenTo(rendererAgent, "start", function() {
            overlayAgent.submit(drawOverlay, fieldAgent.value(), null);
        });
        overlayAgent.listenTo(configuration, "change", function() {
            var changed = _.keys(configuration.changedAttributes())
            // if only overlay relevant flags have changed...
            if (_.intersection(changed, ["overlayType", "showGridPoints"]).length > 0) {
                overlayAgent.submit(drawOverlay, fieldAgent.value(), configuration.get("overlayType"));
            }
        });

        // Add event handlers for showing, updating, and removing location details.
        inputController.on("click", showLocationDetails);
        fieldAgent.on("update", updateLocationDetails);
        d3.select("#location-close").on("click", _.partial(clearLocationDetails, true));

        // Modify menu depending on what mode we're in.
        configuration.on("change:param", function(context, mode) {
            d3.selectAll(".ocean-mode").classed("invisible", mode !== "ocean");
            d3.selectAll(".wind-mode").classed("invisible", mode !== "wind");
        });

        // Add handlers for mode buttons.
        d3.select("#wind-mode-enable").on("click", function() {
            if (configuration.get("param") !== "wind") {
                configuration.save({param: "wind", surface: "surface", level: "level", overlayType: "default"});
            }
        });
        configuration.on("change:param", function(x, param) {
            d3.select("#wind-mode-enable").classed("highlighted", param === "wind");
        });
        d3.select("#ocean-mode-enable").on("click", function() {
            if (configuration.get("param") !== "ocean") {
                // When switching between modes, there may be no associated data for the current date. So we need
                // find the closest available according to the catalog. This is not necessary if date is "current".
                // UNDONE: this code is annoying. should be easier to get date for closest ocean product.
                var ocean = {param: "ocean", surface: "surface", level: "currents", overlayType: "default"};
                var attr = _.clone(configuration.attributes);
                if (attr.date === "current") {
                    configuration.save(ocean);
                }
                else {
                    when.all(products.productsFor(_.extend(attr, ocean))).spread(function(product) {
                        if (product.date) {
                            configuration.save(_.extend(ocean, µ.dateToConfig(product.date)));
                        }
                    }).otherwise(report.error);
                }
                stopCurrentAnimation(true);  // cleanup particle artifacts over continents
            }
        });
        configuration.on("change:param", function(x, param) {
            d3.select("#ocean-mode-enable").classed("highlighted", param === "ocean");
        });

        // Add handler for map visibility toggle.
        d3.select("#toggle-map").on("click", function() {
            var hidden = d3.select("#map").classed("hidden");
            d3.selectAll("#map, #foreground, #overlay").classed("hidden", !hidden);
            d3.select("#toggle-map").classed("highlighted", !hidden);
        });

        // Image adjustment (brightness, contrast & blur) sliders
        var displayEl = d3.select("#display");

        function updateImageFilters() {
            var brightness = d3.select("#brightness-slider").property("value");
            var contrast = d3.select("#contrast-slider").property("value");
            var blur = d3.select("#blur-slider").property("value");
            currentBlur = +blur;
            // Perlin spatial smoothing: slider controls grid spacing
            var gridSpacing = Math.max(1, Math.round(+blur));
            if (gridSpacing !== currentGridSpacing) {
                currentGridSpacing = gridSpacing;
                overlayAgent.submit(drawOverlay, fieldAgent.value(), configuration.get("overlayType"));
            }
            displayEl.style("filter", "grayscale(1) brightness(" + brightness + "%) contrast(" + contrast + "%)");
            // Update numeric value displays
            d3.select("#brightness-value").text(brightness);
            d3.select("#contrast-value").text(contrast);
            d3.select("#blur-value").text(blur);
        }

        // Image settings are kept in the URL as "img=brightness,contrast,blur,scale" so a view can be shared.
        var IMAGE_SLIDERS = [
            {id: "#brightness-slider", value: 100},
            {id: "#contrast-slider", value: 100},
            {id: "#blur-slider", value: 0},
            {id: "#particle-scale-slider", value: 1}
        ];

        function updateImageSettings() {
            currentParticleScale = +d3.select("#particle-scale-slider").property("value");
            d3.select("#particle-scale-value").text(currentParticleScale.toFixed(1));
            updateImageFilters();
        }

        function applyImageSettings(text) {
            var values = (text || "").split(",");
            IMAGE_SLIDERS.forEach(function(slider, i) {
                var value = parseFloat(values[i]);
                // The range input itself clamps values to its min and max.
                d3.select(slider.id).property("value", _.isFinite(value) ? value : slider.value);
            });
            updateImageSettings();
        }

        function saveImageSettings() {
            var values = IMAGE_SLIDERS.map(function(slider) { return +d3.select(slider.id).property("value"); });
            var isDefault = IMAGE_SLIDERS.every(function(slider, i) { return slider.value === values[i]; });
            var text = isDefault ? "" : values.join(",");
            if (text !== configuration.get("image")) {
                configuration.save({image: text});
            }
        }
        var saveImageSettings_debounced = _.debounce(saveImageSettings, 400);

        IMAGE_SLIDERS.forEach(function(slider) {
            d3.select(slider.id).on("input", function() {
                updateImageSettings();
                saveImageSettings_debounced();
            });
        });
        configuration.on("change:image", function(source, text) {
            applyImageSettings(text);
        });

        d3.select("#reset-image").on("click", function() {
            applyImageSettings("");
            saveImageSettings();
        });

        // Initialize filter
        updateImageSettings();

        // About modal — build content and bind handlers
        var aboutModal = d3.select("#about-modal");
        var aboutBody = d3.select("#about-modal-body");

        aboutBody.html(
            '<h2>▸ VENTUS — FORK</h2>' +
            '<hr class="about-sep"/>' +
            '<div class="about-section">' +
            '  <span class="about-label">ORIGIN</span>' +
            '  <span>This project is a fork of <strong class="about-highlight">earth</strong>, ' +
            '  an animated visualization of global weather conditions originally created by ' +
            '  <strong>Cameron Beccario</strong>.' +
            '</div>' +
            '<div class="about-section">' +
            '  <span class="about-label">ORIGINAL</span>' +
            '  <a href="https://earth.nullschool.net" target="_blank">earth.nullschool.net</a>' +
            '</div>' +
            '<div class="about-section">' +
            '  <span class="about-label">SOURCE</span>' +
            '  <a href="https://github.com/cambecc/earth" target="_blank">github.com/cambecc/earth</a>' +
            '</div>' +
            '<div class="about-section">' +
            '  <span class="about-label">LICENSE</span>' +
            '  <span>MIT — see original repository for details</span>' +
            '</div>' +
            '<hr class="about-sep"/>' +
            '<div class="about-section">' +
            '  <span class="about-label">FORK BY</span>' +
            '  <span><strong>Santiago Crespo</strong> ' +
            '  (<a href="https://www.instagram.com/santicopi/" target="_blank">@santicopi</a>)</span>' +
            '</div>' +
            '<div class="about-section">' +
            '  <span class="about-label">BUILT W/</span>' +
            '  <span><strong><a href="https://freebuff.io" target="_blank">Freebuff</a></strong> — AI-assisted coding tool</span>' +
            '</div>'
        );

        d3.select("#show-about").on("click", function() {
            d3.event.preventDefault();
            // Hide the menu first
            d3.select("#menu").classed("invisible", true);
            // Show the about modal
            aboutModal.classed("invisible", false);
        });

        function closeAboutModal() {
            aboutModal.classed("invisible", true);
        }

        d3.select("#about-modal-close").on("click", closeAboutModal);

        // Close modal when clicking on the backdrop (outside content area)
        aboutModal.on("click", function() {
            closeAboutModal();
        });
        d3.select("#about-modal-content").on("click", function() {
            d3.event.stopPropagation();
        });

        /**
         * Serialize an SVG layer to an Image of the specified size. Styles that come from the page's style sheet
         * are copied inline because the serialized image cannot see the style sheet.
         */
        function svgToImage(svgEl, w, h) {
            var d = when.defer();
            var clone = svgEl.cloneNode(true);
            var originals = svgEl.querySelectorAll("*"), copies = clone.querySelectorAll("*");
            for (var i = 0; i < originals.length; i++) {
                if (originals[i].closest("defs")) {
                    continue;  // shared shapes must keep inheriting the style of whoever uses them
                }
                var style = window.getComputedStyle(originals[i]);
                ["fill", "stroke", "stroke-width"].forEach(function(name) {
                    copies[i].style.setProperty(name, style.getPropertyValue(name));
                });
            }
            // The foreground reuses the sphere defined in the map layer, so bring a copy along.
            if (!clone.querySelector("#sphere") && document.getElementById("sphere")) {
                var defs = document.createElementNS("http://www.w3.org/2000/svg", "defs");
                defs.appendChild(document.getElementById("sphere").cloneNode(true));
                clone.insertBefore(defs, clone.firstChild);
            }
            clone.removeAttribute("style");
            clone.removeAttribute("class");
            clone.setAttribute("viewBox", "0 0 " + svgEl.getAttribute("width") + " " + svgEl.getAttribute("height"));
            clone.setAttribute("width", w);
            clone.setAttribute("height", h);
            var svgData = new XMLSerializer().serializeToString(clone);
            var url = URL.createObjectURL(new Blob([svgData], {type: "image/svg+xml;charset=utf-8"}));
            var img = new Image();
            img.onload = function() { URL.revokeObjectURL(url); d.resolve(img); };
            img.onerror = function() { URL.revokeObjectURL(url); d.reject(new Error("Cannot render map layer")); };
            img.src = url;
            return d.promise;
        }

        /**
         * Builds an object that combines the map layers, as seen on screen, onto one canvas of the specified size.
         * Used for both screenshots and recordings. Call refresh() (async) to pick up changes in the SVG layers and
         * draw() to paint the current frame.
         */
        function buildCompositor(w, h) {
            function newCanvas() {
                var c = document.createElement("canvas");
                c.width = w;
                c.height = h;
                return c;
            }
            var hasFilter = HAS_CANVAS_FILTER;
            var output = newCanvas(), layers = hasFilter ? newCanvas() : output;
            var outputCtx = output.getContext("2d", {willReadFrequently: !hasFilter});
            var layersCtx = hasFilter ? layers.getContext("2d") : outputCtx;
            var images = {}, refreshing = null, refreshAgain = false;

            function refresh() {
                if (refreshing) {
                    refreshAgain = true;
                    return refreshing;
                }
                refreshing = when.all([
                    svgToImage(d3.select("#map").node(), w, h),
                    svgToImage(d3.select("#foreground").node(), w, h)
                ]).then(function(result) {
                    images = {"#map": result[0], "#foreground": result[1]};
                }).ensure(function() {
                    refreshing = null;
                    if (refreshAgain) {
                        refreshAgain = false;
                        refresh().otherwise(report.error);
                    }
                });
                return refreshing;
            }

            function draw() {
                var brightness = +d3.select("#brightness-slider").property("value");
                var contrast = +d3.select("#contrast-slider").property("value");
                layersCtx.fillStyle = "#000000";
                layersCtx.fillRect(0, 0, w, h);
                // Same stacking order as the page.
                ["#map", "#animation", "#overlay", "#foreground"].forEach(function(id) {
                    var layer = d3.select(id), source = images[id] || layer.node();
                    if (!layer.classed("hidden")) {
                        layersCtx.drawImage(source, 0, 0, w, h);
                    }
                });
                if (hasFilter) {
                    outputCtx.filter =
                        "grayscale(1) brightness(" + brightness + "%) contrast(" + contrast + "%)";
                    outputCtx.drawImage(layers, 0, 0);
                    return;
                }
                // Fallback: same adjustment, pixel by pixel.
                var imageData = outputCtx.getImageData(0, 0, w, h), data = imageData.data;
                var factor = brightness / 100 * contrast / 100, offset = 128 - 128 * contrast / 100;
                for (var i = 0; i < data.length; i += 4) {
                    // Uint8ClampedArray clamps the result to [0, 255].
                    data[i] = data[i+1] = data[i+2] =
                        (0.2126 * data[i] + 0.7152 * data[i+1] + 0.0722 * data[i+2]) * factor + offset;
                }
                outputCtx.putImageData(imageData, 0, 0);
            }

            return {canvas: output, refresh: refresh, draw: draw};
        }

        // Screenshot capture function
        function captureScreenshot() {
            var scale = window.devicePixelRatio || 1;
            var compositor = buildCompositor(Math.floor(view.width * scale), Math.floor(view.height * scale));
            compositor.refresh().then(function() {
                compositor.draw();
                // Trigger download
                var link = document.createElement("a");
                link.download = "ventus-screenshot-" + new Date().toISOString().slice(0, 19).replace(/:/g, "-") + ".png";
                link.href = compositor.canvas.toDataURL("image/png");
                link.click();

                // Flash confirmation after capture completes
                var flashEl = d3.select("#capture-flash");
                flashEl.classed("active", true);
                flashEl.classed("fade", false);
                setTimeout(function() {
                    flashEl.classed("fade", true);
                    flashEl.classed("active", false);
                    // Clean up after fade transition completes
                    setTimeout(function() {
                        flashEl.classed("fade", false);
                    }, 310);
                }, 120);
            }).otherwise(function(err) {
                report.error("Screenshot failed: " + err.message);
            });
        }

        d3.select("#capture-screenshot").on("click", captureScreenshot);

        // Screen recording state & function — uses canvas.captureStream() instead of getDisplayMedia()
        // Benefits: no permission dialog, no mouse cursor captured, full control over what's recorded
        var recorder = null;
        var recordingChunks = [];
        var recButton = d3.select("#record-screen");
        var recordingTimer = null;
        var renderInterval = null;
        var recordingStarting = false;  // guard against double-click while SVGs load

        // FPS selector – highlight clicked button and de-highlight others
        d3.selectAll(".rec-fps").on("click", function() {
            d3.selectAll(".rec-fps").classed("highlighted", false);
            d3.select(this).classed("highlighted", true);
        });

        function getSelectedFps() {
            return +d3.select(".rec-fps.highlighted").attr("data-fps") || 30;
        }

        // Bitrate quality selector – highlight clicked button
        d3.selectAll(".rec-quality").on("click", function() {
            d3.selectAll(".rec-quality").classed("highlighted", false);
            d3.select(this).classed("highlighted", true);
        });

        function getSelectedBitrate() {
            // data-bitrate is in kbps, convert to bps for MediaRecorder
            return (+d3.select(".rec-quality.highlighted").attr("data-bitrate") || 2500) * 1000;
        }

        // Resolution scale selector
        d3.selectAll(".rec-scale").on("click", function() {
            d3.selectAll(".rec-scale").classed("highlighted", false);
            d3.select(this).classed("highlighted", true);
        });

        function getSelectedScale() {
            var val = d3.select(".rec-scale.highlighted").attr("data-scale");
            if (val === "retina") return window.devicePixelRatio || 2;
            return +val || 1;
        }

        function parseDuration(str) {
            // Accept MM:SS or just seconds as number
            var trimmed = str.trim();
            var match = trimmed.match(/^(\d+):(\d{1,2})$/);
            if (match) {
                var mins = +match[1], secs = +match[2];
                return Math.max(1, Math.min(mins * 60 + secs, 3600)); // clamp 1s – 3600s (60min)
            }
            var num = +trimmed;
            if (!isNaN(num) && num > 0) {
                return Math.min(num, 3600);
            }
            return 30; // default 30s
        }

        function getBestMimeType() {
            var types = [
                "video/mp4;codecs=avc1.42E01E",
                "video/mp4;codecs=avc1.4D401E",
                "video/webm;codecs=vp9",
                "video/webm;codecs=vp8",
                "video/webm"
            ];
            for (var j = 0; j < types.length; j++) {
                if (MediaRecorder.isTypeSupported(types[j])) {
                    return types[j];
                }
            }
            return "video/webm";
        }

        function extensionForMime(mime) {
            if (mime.indexOf("mp4") >= 0) return ".mp4";
            if (mime.indexOf("webm") >= 0) return ".webm";
            return ".webm";
        }

        function stopRecording() {
            if (recorder && recorder.state === "recording") {
                recorder.stop();
            }
            renderInterval = null;
            if (recordingTimer) {
                clearTimeout(recordingTimer);
                recordingTimer = null;
            }
        }

        function toggleRecording() {
            if (recorder && recorder.state === "recording") {
                // Stop recording (user-initiated)
                recordingStarting = false;
                stopRecording();
                return;
            }
            // Guard against double-click while SVGs are still serializing
            if (recordingStarting) return;
            recordingStarting = true;

            // Parse duration from input
            var durInput = d3.select("#record-duration").property("value");
            var durationSec = parseDuration(durInput);
            // Normalize display
            var mins = Math.floor(durationSec / 60);
            var secs = durationSec % 60;
            d3.select("#record-duration").property("value",
                (mins < 10 ? "0" : "") + mins + ":" + (secs < 10 ? "0" : "") + secs);

            // Hide the control panel
            var details = d3.select("#details");
            var wasInvisible = details.classed("invisible");
            if (!wasInvisible) {
                details.classed("invisible", true);
            }

            var recScale = getSelectedScale();
            var w = Math.floor(view.width * recScale);
            var h = Math.floor(view.height * recScale);

            // Combines all layers onto an offscreen canvas at target resolution
            var compositor = buildCompositor(w, h);
            var refreshLayers = function() {
                compositor.refresh().otherwise(report.error);
            };

            compositor.refresh().then(function() {
                // Keep the coastlines in sync if the globe is moved while recording.
                rendererAgent.on("redraw render", refreshLayers);

                var mimeType = getBestMimeType();
                var fileExt = extensionForMime(mimeType);

                var recFps = getSelectedFps();
                // Create stream from the offscreen canvas
                var stream = compositor.canvas.captureStream(recFps);
                recordingChunks = [];
                var recBitrate = getSelectedBitrate();
                recorder = new MediaRecorder(stream, { mimeType: mimeType, bitsPerSecond: recBitrate });

                recordingStarting = false;

                recorder.ondataavailable = function(e) {
                    if (e.data.size > 0) {
                        recordingChunks.push(e.data);
                    }
                };

                recorder.onstop = function() {
                    recordingStarting = false;
                    renderInterval = null;
                    rendererAgent.off("redraw render", refreshLayers);
                    if (recordingTimer) {
                        clearTimeout(recordingTimer);
                        recordingTimer = null;
                    }
                    // Hide timer and restore panel visibility
                    d3.select("#recording-timer").classed("invisible", true);
                    if (!wasInvisible) {
                        details.classed("invisible", false);
                    }
                    recButton.text("[REC]");
                    recButton.classed("recording-active", false);
                    recButton.classed("highlighted", false);

                    // Download the recording
                    var blob = new Blob(recordingChunks, { type: mimeType });
                    var url = URL.createObjectURL(blob);
                    var link = document.createElement("a");
                    link.download = "ventus-recording-" + new Date().toISOString().slice(0, 19).replace(/:/g, "-") + fileExt;
                    link.href = url;
                    link.click();
                    setTimeout(function() { URL.revokeObjectURL(url); }, 1000);
                    recorder = null;
                };

                recorder.onerror = function() {
                    recordingStarting = false;
                    renderInterval = null;
                    rendererAgent.off("redraw render", refreshLayers);
                    if (recordingTimer) {
                        clearTimeout(recordingTimer);
                        recordingTimer = null;
                    }
                    d3.select("#recording-timer").classed("invisible", true);
                    if (!wasInvisible) {
                        details.classed("invisible", false);
                    }
                    recButton.text("[REC]");
                    recButton.classed("recording-active", false);
                    recButton.classed("highlighted", false);
                    recorder = null;
                };

                // Render loop: composite all layers onto offscreen canvas at target fps
                // Uses requestAnimationFrame for smooth compositing with browser refresh
                var timerEl = d3.select("#recording-timer");
                var recStartTime = Date.now();
                var totalMs = durationSec * 1000;
                var lastFrameTime = 0;
                var frameInterval = 1000 / recFps;

                function renderFrame(timestamp) {
                    // Check if animation was cancelled
                    if (!renderInterval) return;
                    // Throttle to target fps
                    var delta = timestamp - lastFrameTime;
                    if (delta < frameInterval) {
                        requestAnimationFrame(renderFrame);
                        return;
                    }
                    lastFrameTime = timestamp - (delta % frameInterval);

                    // Update countdown timer (DOM only, not captured in video)
                    var elapsed = Date.now() - recStartTime;
                    var remaining = Math.max(0, Math.round((totalMs - elapsed) / 1000));
                    var m = Math.floor(remaining / 60);
                    var s = remaining % 60;
                    timerEl.text("REC " + (m < 10 ? "0" : "") + m + ":" + (s < 10 ? "0" : "") + s);

                    compositor.draw();
                    requestAnimationFrame(renderFrame);
                };

                // Show recording timer
                d3.select("#recording-timer").classed("invisible", false);

                // Start render loop with requestAnimationFrame
                renderInterval = true;
                requestAnimationFrame(renderFrame);

                recorder.start(1000);

                recButton.text("[REC*]");
                recButton.classed("recording-active", true);

                // Auto-stop after duration
                recordingTimer = setTimeout(function() {
                    if (recorder && recorder.state === "recording") {
                        recorder.stop();
                    }
                }, durationSec * 1000);
            }).otherwise(function(err) {
                // Could not start: leave everything as it was before.
                recordingStarting = false;
                recorder = null;
                rendererAgent.off("redraw render", refreshLayers);
                if (!wasInvisible) {
                    details.classed("invisible", false);
                }
                report.error("Recording failed: " + err.message);
            });
        }

        recButton.on("click", toggleRecording);

        // Add handlers for ocean animation types.
        bindButtonToConfiguration("#animate-currents", {param: "ocean", surface: "surface", level: "currents"});

        // Add handlers for all projection buttons.
        globes.keys().forEach(function(p) {
            bindButtonToConfiguration("#" + p, {projection: p, orientation: ""}, ["projection"]);
        });

        // Rebuild the globe when the window changes size (this includes rotating a touch device).
        d3.select(window).on("resize", _.debounce(function() {
            var size = µ.view();
            if (size.width === view.width && size.height === view.height) return;
            view = size;
            stopCurrentAnimation(true);
            d3.selectAll(".fill-screen").attr("width", view.width).attr("height", view.height);
            globeAgent.submit(buildGlobe, configuration.get("projection"));
        }, 250));

        // Load new weather data by itself when the server has it. Checks often at first, because a server that was
        // asleep starts with old data and updates it within a couple of minutes.
        var lastDataSeen = null, pageStart = Date.now();

        function checkForNewData() {
            var grids = gridAgent.value(), isRecording = recordingStarting || recorder;
            if (document.hidden || isRecording || downloadsInProgress > 0 || !grids ||
                configuration.get("date") !== "current" || configuration.get("param") !== "wind") {
                return;
            }
            d3.json("/api/status", function(error, status) {
                var latest = !error && status && status.lastGfsUpdate;
                if (latest && latest !== lastDataSeen) {
                    lastDataSeen = latest;
                    if (new Date(latest) > grids.primaryGrid.date) {
                        gridAgent.submit(buildGrids);
                    }
                }
            });
        }
        (function scheduleCheck() {
            var isStarting = Date.now() - pageStart < 5 * MINUTE;
            setTimeout(function() {
                checkForNewData();
                scheduleCheck();
            }, isStarting ? 15 * SECOND : 5 * MINUTE);
        })();
        d3.select(document).on("visibilitychange", checkForNewData);
    }

    function start() {
        // Everything is now set up, so load configuration from the hash fragment and kick off change events.
        configuration.fetch();
    }

    when(true).then(init).then(start).otherwise(report.error);

})();
