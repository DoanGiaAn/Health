$(function () {
    // True on phone-sized screens (matches the CSS breakpoint)
    function isMobile() { return window.innerWidth <= 768; }

    // ---------- Sidebar: open / close ----------
    function setSidebar(open) {
        $('#sidebar').toggleClass('collapsed', !open).prop('inert', !open);
        $('body').toggleClass('sb-closed', !open);
    }
    setSidebar(!isMobile()); // open on desktop, closed on mobile
    $('#sidebar-toggle').on('click', function () { setSidebar($('#sidebar').hasClass('collapsed')); });
    $('#sidebar-open').on('click', function () { setSidebar(true); });
    $('#backdrop').on('click', function () { setSidebar(false); });

    // ---------- Switch between the 3 views ----------
    function showView(name) {
        $('.view').removeClass('active');
        $('#view-' + name).addClass('active');
        $('.nav-btn').removeClass('active').filter('[data-view="' + name + '"]').addClass('active');
        if (isMobile()) setSidebar(false);
        if (name === 'hospitals') setupMap(); // the map can only be built once its view is visible
    }
    $('.nav-btn').on('click', function () { showView($(this).data('view')); });

    // ---------- Hospital map and routing (Leafelet) ----------
    var hospitalMap = null;
    var originPoint = null;
    var destinationPoint = null;
    var originMarker = null;
    var destinationMarker = null;
    var routeLine = null;
    var nearbyMarkers = null;
    var searchCache = {};
    var nominatimQueue = Promise.resolve();
    var lastNominatimRequest = 0;
    var hospitalSearchBusy = false;
    var locationRequestId = 0;

    function normalizeQuery(value) {
        return $.trim(value).toLowerCase().replace(/\s+/g, ' ');
    }

    function setRouteMessage(message, ready) {
        $('#route-summary').toggleClass('ready', !!ready);
        $('#route-summary-text').text(message);
        $('#google-maps-link').prop('hidden', true).attr('href', '#');
    }

    function setPlaceStatus(place, message) {
        $('#' + place + '-status').text(message);
    }

    function clearRoute() {
        if (routeLine && hospitalMap) hospitalMap.removeLayer(routeLine);
        routeLine = null;
    }

    function setupMap() {
        if (!window.L) {
            $('#map-hint').text('The map library could not load. Check your connection and refresh.').show();
            return;
        }

        if (!hospitalMap) {
            hospitalMap = L.map('hospital-map').setView([16, 107], 5);
            nearbyMarkers = L.layerGroup().addTo(hospitalMap);

            var tiles = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
                maxZoom: 19,
                attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap contributors</a>'
            });
            tiles.on('tileload', function () { $('#map-hint').hide(); });
            tiles.on('tileerror', function () {
                $('#map-hint').text('Map tiles could not load. Check your connection.').show();
            });
            tiles.addTo(hospitalMap);
        }

        window.setTimeout(function () { hospitalMap.invalidateSize(); }, 150);
    }

    function addPointMarker(point, place) {
        var isOrigin = place === 'origin';
        var options = {
            radius: 8,
            color: isOrigin ? '#6fc3b2' : '#f08b78',
            fillColor: isOrigin ? '#6fc3b2' : '#f08b78',
            fillOpacity: 1,
            weight: 2
        };
        var marker = isOrigin ? originMarker : destinationMarker;
        var label = $('<span>').text(point.label)[0];

        if (marker) {
            marker.setLatLng([point.lat, point.lon]).setPopupContent(label);
        } else {
            marker = L.circleMarker([point.lat, point.lon], options).bindPopup(label).addTo(hospitalMap);
        }

        if (isOrigin) originMarker = marker;
        else destinationMarker = marker;
    }

    function removePointMarker(place) {
        var marker = place === 'origin' ? originMarker : destinationMarker;
        if (marker && hospitalMap) hospitalMap.removeLayer(marker);
        if (place === 'origin') originMarker = null;
        else destinationMarker = null;
    }

    function requestNominatim(params, cacheKey) {
        if (Object.prototype.hasOwnProperty.call(searchCache, cacheKey)) {
            return Promise.resolve(searchCache[cacheKey]);
        }

        var request = nominatimQueue.then(function () {
            var wait = Math.max(0, 1100 - (Date.now() - lastNominatimRequest));
            return new Promise(function (resolve) { window.setTimeout(resolve, wait); }).then(function () {
                lastNominatimRequest = Date.now();
                return $.ajax({
                    url: 'https://nominatim.openstreetmap.org/search',
                    method: 'GET',
                    data: params,
                    dataType: 'json',
                    timeout: 15000,
                    headers: { Accept: 'application/json' }
                }).then(function (results) {
                    searchCache[cacheKey] = results;
                    return results;
                });
            });
        });

        nominatimQueue = request.then(function () {}, function () {});
        return request;
    }

    function findPlace(query) {
        var cacheKey = 'place:' + normalizeQuery(query);
        return requestNominatim({
            q: query,
            format: 'jsonv2',
            limit: 1,
            addressdetails: 1
        }, cacheKey).then(function (results) {
            if (!results.length) throw new Error('No matching place was found. Try a more specific address or city.');

            var result = results[0];
            var point = { lat: Number(result.lat), lon: Number(result.lon), label: result.display_name };
            if (!Number.isFinite(point.lat) || !Number.isFinite(point.lon)) {
                throw new Error('The place result did not include valid coordinates.');
            }
            return point;
        });
    }

    function findNearbyHospitals(center) {
        var latitudeSpan = 0.08;
        var longitudeSpan = Math.min(1.5, latitudeSpan / Math.max(0.2, Math.cos(center.lat * Math.PI / 180)));
        var viewbox = [center.lon - longitudeSpan, center.lat + latitudeSpan,
            center.lon + longitudeSpan, center.lat - latitudeSpan].join(',');
        var cacheKey = 'hospitals:' + center.lat.toFixed(3) + ':' + center.lon.toFixed(3);

        return requestNominatim({
            q: 'hospital',
            format: 'jsonv2',
            limit: 12,
            addressdetails: 1,
            viewbox: viewbox,
            bounded: 1
        }, cacheKey).then(function (results) {
            nearbyMarkers.clearLayers();
            var bounds = [];

            results.forEach(function (result) {
                var lat = Number(result.lat);
                var lon = Number(result.lon);
                if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;

                var label = result.display_name || result.name || 'Hospital';
                L.circleMarker([lat, lon], {
                    radius: 6,
                    color: '#ffffff',
                    fillColor: '#f08b78',
                    fillOpacity: 1,
                    weight: 2
                }).bindPopup($('<span>').text(label)[0]).addTo(nearbyMarkers);
                bounds.push([lat, lon]);
            });

            bounds.push([center.lat, center.lon]);
            hospitalMap.fitBounds(bounds, { padding: [30, 30], maxZoom: 14 });

            if (!results.length) {
                setRouteMessage('No nearby hospitals were found in this area. Try a nearby city or a more specific place.', false);
            } else {
                setRouteMessage('Showing ' + results.length + ' nearby hospital result' + (results.length === 1 ? '' : 's') + '. Add a starting point to plan a driving route.', true);
            }
        });
    }

    function resolvePlace(place) {
        var isOrigin = place === 'origin';
        var selector = isOrigin ? '#origin-input' : '#destination-input';
        var query = $.trim($(selector).val());
        var currentPoint = isOrigin ? originPoint : destinationPoint;

        if (!query) return Promise.reject(new Error('Enter a ' + (isOrigin ? 'starting point' : 'hospital or destination') + ' first.'));
        if (currentPoint && currentPoint.query === normalizeQuery(query)) return Promise.resolve(currentPoint);

        setPlaceStatus(place, 'Searching…');
        return findPlace(query).then(function (point) {
            point.query = normalizeQuery(query);
            if (isOrigin) originPoint = point;
            else destinationPoint = point;
            addPointMarker(point, place);
            setPlaceStatus(place, 'Place found.');
            return point;
        }).catch(function (error) {
            setPlaceStatus(place, error.message || 'Search failed. Check your connection and try again.');
            throw error;
        });
    }

    function formatDuration(seconds) {
        var minutes = Math.max(1, Math.round(seconds / 60));
        var hours = Math.floor(minutes / 60);
        var remainingMinutes = minutes % 60;
        if (hours && remainingMinutes) return hours + ' hr ' + remainingMinutes + ' min';
        if (hours) return hours + ' hr';
        return minutes + ' min';
    }

    function drawRoute(origin, destination) {
        if ($('#travel-mode').val() !== 'driving') {
            throw new Error('Walking and cycling routes are not available from this public routing service. Choose driving.');
        }

        var coordinates = origin.lon + ',' + origin.lat + ';' + destination.lon + ',' + destination.lat;
        var url = 'https://router.project-osrm.org/route/v1/driving/' + coordinates;
        return $.ajax({
            url: url,
            method: 'GET',
            data: { overview: 'full', geometries: 'geojson' },
            dataType: 'json',
            timeout: 20000
        }).then(function (response) {
            if (response.code !== 'Ok' || !response.routes || !response.routes.length) {
                throw new Error(response.code === 'NoRoute' ? 'No driving route was found between these places.' : 'The routing service could not find a route. Try different places.');
            }

            var route = response.routes[0];
            clearRoute();
            nearbyMarkers.clearLayers();
            routeLine = L.geoJSON(route.geometry, {
                style: { color: '#6fc3b2', weight: 5, opacity: 0.9 }
            }).addTo(hospitalMap);
            hospitalMap.fitBounds(routeLine.getBounds().pad(0.12));
            setRouteMessage((route.distance / 1000).toFixed(2) + ' km · Estimated driving time ' + formatDuration(route.duration) + '.', true);

            var mapsUrl = 'https://www.google.com/maps/dir/?api=1' +
                '&origin=' + encodeURIComponent(origin.lat + ',' + origin.lon) +
                '&destination=' + encodeURIComponent(destination.lat + ',' + destination.lon) +
                '&travelmode=driving';
            $('#google-maps-link').attr('href', mapsUrl).prop('hidden', false);
        });
    }

    function setHospitalControlsDisabled(disabled) {
        $('#origin-input, #destination-input, #origin-search-btn, #destination-search-btn, #near-me-btn').prop('disabled', disabled);
    }

    function searchHospitals(source) {
        if (hospitalSearchBusy) return;
        setupMap();
        if (!hospitalMap) {
            setRouteMessage('The map is unavailable. Check your connection and refresh the page.', false);
            return;
        }
        clearRoute();
        nearbyMarkers.clearLayers();
        setRouteMessage('Searching for places…', false);
        hospitalSearchBusy = true;
        setHospitalControlsDisabled(true);

        var search;
        if (source === 'origin') {
            search = resolvePlace('origin').then(function (origin) {
                if ($.trim($('#destination-input').val())) {
                    return resolvePlace('destination').then(function (destination) {
                        return drawRoute(origin, destination);
                    });
                }
                hospitalMap.setView([origin.lat, origin.lon], 13);
                setRouteMessage('Starting point set. Enter and search for a hospital to plan a driving route.', false);
            });
        } else {
            search = resolvePlace('destination').then(function (destination) {
                if ($.trim($('#origin-input').val())) {
                    return resolvePlace('origin').then(function (origin) {
                        return drawRoute(origin, destination);
                    });
                }
                return findNearbyHospitals(destination);
            });
        }

        search.catch(function (error) {
            setRouteMessage(error.message || 'Search failed. Check your connection and try again.', false);
        }).then(function () {
            hospitalSearchBusy = false;
            setHospitalControlsDisabled(false);
        });
    }

    function invalidatePlace(place) {
        var isOrigin = place === 'origin';
        var point = isOrigin ? originPoint : destinationPoint;
        var value = normalizeQuery($('#' + place + '-input').val());
        if (point && point.query !== value) {
            if (isOrigin) originPoint = null;
            else destinationPoint = null;
            removePointMarker(place);
            clearRoute();
            nearbyMarkers.clearLayers();
            setPlaceStatus(place, '');
            setRouteMessage('Search both places to plan a driving route.', false);
        }
    }

    $('#origin-search-btn').on('click', function () { searchHospitals('origin'); });
    $('#destination-search-btn').on('click', function () { searchHospitals('destination'); });
    $('#origin-input, #destination-input').on('keydown', function (event) {
        if (event.key === 'Enter') {
            event.preventDefault();
            searchHospitals(this.id === 'origin-input' ? 'origin' : 'destination');
        }
    }).on('input', function () {
        invalidatePlace(this.id === 'origin-input' ? 'origin' : 'destination');
    });

    $('#travel-mode').on('change', function () {
        if (this.value !== 'driving') {
            setRouteMessage('Walking and cycling routes are unavailable from this public routing service. Choose driving.', false);
        }
    });

    $('#near-me-btn').on('click', function () {
        setupMap();
        if (!hospitalMap) {
            setPlaceStatus('origin', 'The map is unavailable. Check your connection and refresh the page.');
            return;
        }

        if (!window.isSecureContext) {
            setPlaceStatus('origin', 'Location access requires HTTPS. Open this site using HTTPS or localhost.');
            return;
        }

        if (!navigator.geolocation) {
            setPlaceStatus('origin', 'Location is not available in this browser.');
            return;
        }

        var $locationButton = $('#near-me-btn');
        var requestId = ++locationRequestId;
        $locationButton.prop('disabled', true);
        setPlaceStatus('origin', 'Requesting your device location…');
        var locationWatchdog = window.setTimeout(function () {
            if (requestId !== locationRequestId) return;
            locationRequestId++;
            $locationButton.prop('disabled', false);
            setPlaceStatus('origin', 'The browser did not return a location. Check Windows Location services and site permission, then retry or enter a starting place.');
        }, 20000);

        navigator.geolocation.getCurrentPosition(function (position) {
            if (requestId !== locationRequestId) return;
            window.clearTimeout(locationWatchdog);
            locationRequestId++;

            var lat = position.coords.latitude;
            var lon = position.coords.longitude;
            var label = 'Current location (' + lat.toFixed(5) + ', ' + lon.toFixed(5) + ')';
            $('#origin-input').val(label);
            originPoint = { lat: lat, lon: lon, label: label, query: normalizeQuery(label) };
            addPointMarker(originPoint, 'origin');
            hospitalMap.setView([lat, lon], 13);
            clearRoute();
            nearbyMarkers.clearLayers();
            setPlaceStatus('origin', 'Location set. Search for a hospital to plan a route.');
            setRouteMessage('Your starting point is ready. Search for a hospital to plan a driving route.', false);
            $locationButton.prop('disabled', false);
        }, function (error) {
            if (requestId !== locationRequestId) return;
            window.clearTimeout(locationWatchdog);
            locationRequestId++;

            var message = 'Could not get your location. Enter a starting place instead.';
            if (error.code === 1) message = 'Location permission was denied. Allow location access in your browser settings, or enter a starting place.';
            if (error.code === 2) message = 'Your location is unavailable right now. Check device location services or enter a starting place.';
            if (error.code === 3) message = 'Location timed out. Check that Windows Location services and this site’s browser permission are enabled, then try again or enter a starting place.';
            setPlaceStatus('origin', message);
            $locationButton.prop('disabled', false);
        }, { enableHighAccuracy: false, timeout: 25000, maximumAge: 600000 });
    });

    // ---------- Advisor chat ----------
    function updateSendButton() {
        $('#send-btn').prop('disabled', !$.trim($('#user-input').val()));
    }

    function scrollChatToBottom() {
        $('#chat-messages').scrollTop($('#chat-messages')[0].scrollHeight);
    }

    function addMessage(classes, text) {
        var $msg = $('<div class="msg"></div>').addClass(classes).text(text);
        $('#chat-messages').append($msg);
        scrollChatToBottom();
        return $msg;
    }

    function sendMessage() {
        var text = $.trim($('#user-input').val());
        if (!text) return;

        $('#view-advisor').addClass('chatting');
        addMessage('user', text);
        $('#user-input').val('');
        updateSendButton();
        var $waiting = addMessage('ai thinking', 'Thinking…');

        $.ajax({
            url: 'api.php',
            method: 'POST',
            contentType: 'application/json',
            data: JSON.stringify({ message: text }),
            dataType: 'json'
        }).done(function (res) {
            $waiting.removeClass('thinking').text(res.reply || 'No answer came back. Please try again.');
        }).fail(function (xhr) {
            var msg = xhr.responseJSON && xhr.responseJSON.error;
            $waiting.removeClass('thinking').text(msg || "Couldn't reach the advisor. Check that api.php is running, then try again.");
        }).always(scrollChatToBottom);
    }

    $('#user-input').on('input', updateSendButton).on('keydown', function (e) {
        if (e.key === 'Enter' && !e.originalEvent.isComposing) sendMessage();
    });
    $('#send-btn').on('click', sendMessage);

    $(document).on('click', '[data-prompt]', function () {
        showView('advisor');
        $('#user-input').val($(this).data('prompt'));
        sendMessage();
    });

    $('#new-chat-btn').on('click', function () {
        $('#chat-messages').empty();
        $('#view-advisor').removeClass('chatting');
        $('#user-input').val('');
        updateSendButton();
        showView('advisor');
        if (!isMobile()) $('#user-input').trigger('focus');
    });
});

