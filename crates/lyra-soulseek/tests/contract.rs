//! Contract tests: the real [`lyra_soulseek::SlskdClient`] against a mock slskd
//! HTTP server (recorded JSON fixtures hand-written from the slskd 0.26.2 API).
//!
//! Covers the search lifecycle (create → incremental poll → stop/delete), result
//! filtering + grouping, download enqueue/progress/complete/cancel, and error /
//! 401 handling. No real Soulseek network is touched.

mod common;

use common::MockSlskd;
use lyra_soulseek::models::{group_results, QueueDownloadRequest, SearchFilters};
use lyra_soulseek::{Error, SearchRequest, SlskdClient, UserDownloads};

const KEY: &str = "contracttestapikey000000";

fn client(mock: &MockSlskd) -> SlskdClient {
    SlskdClient::new(mock.origin(), KEY).unwrap()
}

// --- fixtures ---------------------------------------------------------------

fn search_created(id: &str) -> String {
    format!(
        r#"{{"id":"{id}","searchText":"daft punk flac","state":"InProgress","fileCount":0,"responseCount":0,"token":123,"isComplete":false,"responses":[]}}"#
    )
}

/// First poll: one peer with a FLAC and an MP3.
fn search_poll1(id: &str) -> String {
    format!(
        r#"{{"id":"{id}","searchText":"daft punk flac","state":"InProgress","fileCount":2,"responseCount":1,"token":123,"isComplete":false,"responses":[
          {{"username":"alice","hasFreeUploadSlot":true,"queueLength":0,"uploadSpeed":512000,"fileCount":2,"files":[
            {{"filename":"@alice\\Music\\Daft Punk\\01 - One More Time.flac","size":32000000,"extension":"flac","code":1,"bitDepth":16,"sampleRate":44100,"length":320}},
            {{"filename":"@alice\\Music\\Daft Punk\\01 - One More Time.mp3","size":8000000,"extension":"mp3","code":1,"bitRate":320,"isVariableBitRate":false,"length":320}}
          ],"lockedFileCount":0,"lockedFiles":[]}}
        ]}}"#
    )
}

/// Second poll: adds a second peer with a 24/96 FLAC; search completes.
fn search_poll2(id: &str) -> String {
    format!(
        r#"{{"id":"{id}","searchText":"daft punk flac","state":"Completed, TimedOut","fileCount":3,"responseCount":2,"token":123,"isComplete":true,"responses":[
          {{"username":"alice","hasFreeUploadSlot":true,"queueLength":0,"uploadSpeed":512000,"fileCount":2,"files":[
            {{"filename":"@alice\\Music\\Daft Punk\\01 - One More Time.flac","size":32000000,"extension":"flac","code":1,"bitDepth":16,"sampleRate":44100,"length":320}},
            {{"filename":"@alice\\Music\\Daft Punk\\01 - One More Time.mp3","size":8000000,"extension":"mp3","code":1,"bitRate":320,"length":320}}
          ],"lockedFileCount":0,"lockedFiles":[]}},
          {{"username":"bob","hasFreeUploadSlot":false,"queueLength":4,"uploadSpeed":1048576,"fileCount":1,"files":[
            {{"filename":"@bob\\hi-res\\track.flac","size":90000000,"extension":"flac","code":1,"bitDepth":24,"sampleRate":96000,"length":300}}
          ],"lockedFileCount":0,"lockedFiles":[]}}
        ]}}"#
    )
}

// --- search lifecycle -------------------------------------------------------

#[test]
fn search_create_and_incremental_poll() {
    let mock = MockSlskd::start();
    mock.require_key(KEY);
    let id = "11111111-1111-1111-1111-111111111111";
    mock.on("POST", "/api/v0/searches", 200, search_created(id));
    // Two queued responses for the same GET → incremental.
    mock.on(
        "GET",
        &format!("/api/v0/searches/{id}"),
        200,
        search_poll1(id),
    );
    mock.on(
        "GET",
        &format!("/api/v0/searches/{id}"),
        200,
        search_poll2(id),
    );

    let c = client(&mock);
    let created = c
        .create_search(&SearchRequest {
            search_text: "daft punk flac".into(),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(created.id, id);
    assert!(!created.completed());

    // Poll 1: one peer, still in progress.
    let s1 = c.get_search(id, true).unwrap();
    assert_eq!(s1.responses.len(), 1);
    assert!(!s1.completed());

    // Poll 2: two peers, completed.
    let s2 = c.get_search(id, true).unwrap();
    assert_eq!(s2.responses.len(), 2);
    assert!(s2.completed(), "state '{}' should be complete", s2.state);

    // The POST carried the query in a camelCase body.
    let reqs = mock.requests();
    let post = reqs.iter().find(|r| r.method == "POST").unwrap();
    assert!(
        post.body.contains("\"searchText\":\"daft punk flac\""),
        "body was {}",
        post.body
    );
    // includeResponses flowed through as a query param.
    assert!(reqs
        .iter()
        .any(|r| r.query.contains("includeResponses=true")));
}

#[test]
fn filters_and_grouping() {
    let mock = MockSlskd::start();
    let id = "22222222-2222-2222-2222-222222222222";
    mock.on(
        "GET",
        &format!("/api/v0/searches/{id}"),
        200,
        search_poll2(id),
    );
    let c = client(&mock);
    let search = c.get_search(id, true).unwrap();

    // FLAC-only: drops the mp3; keeps alice's one flac + bob's flac.
    let flac = SearchFilters {
        formats: vec!["flac".into()],
        ..Default::default()
    };
    let groups = group_results(&search, &flac);
    assert_eq!(groups.len(), 2);
    let alice = groups.iter().find(|g| g.username == "alice").unwrap();
    assert_eq!(alice.file_count, 1);
    assert_eq!(alice.folders[0].files[0].format, "FLAC");
    assert!(alice.has_free_upload_slot);
    let bob = groups.iter().find(|g| g.username == "bob").unwrap();
    assert_eq!(bob.queue_length, 4);
    assert!(!bob.has_free_upload_slot);

    // Min 24-bit, 96 kHz: only bob's hi-res FLAC survives.
    let hires = SearchFilters {
        lossless_only: true,
        min_bit_depth: Some(24),
        min_sample_rate: Some(96000),
        ..Default::default()
    };
    let groups = group_results(&search, &hires);
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0].username, "bob");
    assert_eq!(groups[0].folders[0].files[0].bit_depth, Some(24));
    assert_eq!(groups[0].folders[0].files[0].sample_rate, Some(96000));
}

#[test]
fn stop_and_delete_search() {
    let mock = MockSlskd::start();
    let id = "33333333-3333-3333-3333-333333333333";
    mock.on("PUT", &format!("/api/v0/searches/{id}"), 204, "");
    mock.on("DELETE", &format!("/api/v0/searches/{id}"), 204, "");
    let c = client(&mock);
    c.stop_search(id).unwrap();
    c.delete_search(id).unwrap();
    assert_eq!(mock.count("PUT", &format!("/api/v0/searches/{id}")), 1);
    assert_eq!(mock.count("DELETE", &format!("/api/v0/searches/{id}")), 1);
}

// --- downloads --------------------------------------------------------------

#[test]
fn enqueue_and_poll_download_to_completion() {
    let mock = MockSlskd::start();
    let user = "alice";
    let tid = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    mock.on(
        "POST",
        &format!("/api/v0/transfers/downloads/{user}"),
        201,
        "",
    );
    // downloads() progression: queued → in progress → completed.
    let queued = format!(
        r#"[{{"username":"{user}","directories":[{{"directory":"@alice\\Music","fileCount":1,"files":[
          {{"id":"{tid}","username":"{user}","filename":"@alice\\Music\\track.flac","size":1000,"bytesTransferred":0,"percentComplete":0.0,"averageSpeed":0.0,"state":"Queued, Remotely","direction":"Download","placeInQueue":3}}
        ]}}]}}]"#
    );
    let progressing = format!(
        r#"[{{"username":"{user}","directories":[{{"directory":"@alice\\Music","fileCount":1,"files":[
          {{"id":"{tid}","username":"{user}","filename":"@alice\\Music\\track.flac","size":1000,"bytesTransferred":500,"percentComplete":50.0,"averageSpeed":250000.0,"state":"InProgress","direction":"Download"}}
        ]}}]}}]"#
    );
    let done = format!(
        r#"[{{"username":"{user}","directories":[{{"directory":"@alice\\Music","fileCount":1,"files":[
          {{"id":"{tid}","username":"{user}","filename":"@alice\\Music\\track.flac","size":1000,"bytesTransferred":1000,"percentComplete":100.0,"averageSpeed":250000.0,"state":"Completed, Succeeded","direction":"Download"}}
        ]}}]}}]"#
    );
    mock.on("GET", "/api/v0/transfers/downloads", 200, queued);
    mock.on("GET", "/api/v0/transfers/downloads", 200, progressing);
    mock.on("GET", "/api/v0/transfers/downloads", 200, done);

    let c = client(&mock);
    c.enqueue_downloads(
        user,
        &[QueueDownloadRequest {
            filename: "@alice\\Music\\track.flac".into(),
            size: 1000,
        }],
    )
    .unwrap();

    // The enqueue body is a JSON array of {filename,size}.
    let post = mock
        .requests()
        .into_iter()
        .find(|r| r.method == "POST")
        .unwrap();
    assert!(
        post.body
            .contains("\"filename\":\"@alice\\\\Music\\\\track.flac\""),
        "body {}",
        post.body
    );
    assert!(post.body.contains("\"size\":1000"));

    // Poll to completion.
    let t1 = UserDownloads::flatten(&c.downloads().unwrap());
    assert_eq!(t1[0].place_in_queue, Some(3));
    assert!(!t1[0].is_complete());

    let t2 = UserDownloads::flatten(&c.downloads().unwrap());
    assert_eq!(t2[0].percent_complete, 50.0);

    let t3 = UserDownloads::flatten(&c.downloads().unwrap());
    assert!(
        t3[0].succeeded(),
        "state '{}' should be succeeded",
        t3[0].state
    );
    assert!(!t3[0].failed());
}

#[test]
fn download_error_state_is_failure() {
    let mock = MockSlskd::start();
    let user = "carol";
    let tid = "cccccccc-cccc-cccc-cccc-cccccccccccc";
    let errored = format!(
        r#"{{"username":"{user}","directories":[{{"directory":"d","fileCount":1,"files":[
          {{"id":"{tid}","username":"{user}","filename":"x\\y.flac","size":10,"state":"Completed, Errored","direction":"Download","exception":"peer offline"}}
        ]}}]}}"#
    );
    mock.on(
        "GET",
        &format!("/api/v0/transfers/downloads/{user}"),
        200,
        errored,
    );
    let c = client(&mock);
    let ud = c.downloads_for(user).unwrap();
    let t = &ud.directories[0].files[0];
    assert!(t.is_complete());
    assert!(t.failed());
    assert!(!t.succeeded());
    assert_eq!(t.exception.as_deref(), Some("peer offline"));
}

#[test]
fn cancel_download_sends_remove_flag() {
    let mock = MockSlskd::start();
    let user = "dave";
    let tid = "dddddddd-dddd-dddd-dddd-dddddddddddd";
    mock.on(
        "DELETE",
        &format!("/api/v0/transfers/downloads/{user}/{tid}"),
        204,
        "",
    );
    let c = client(&mock);
    c.cancel_download(user, tid, true).unwrap();
    let req = mock
        .requests()
        .into_iter()
        .find(|r| r.method == "DELETE")
        .unwrap();
    assert!(
        req.query.contains("remove=true"),
        "query was '{}'",
        req.query
    );
}

#[test]
fn remove_completed_downloads_hits_the_all_completed_route() {
    // "Clear finished" removes every completed record so cleared rows do not
    // reappear on the next snapshot (design-007 backend gap).
    let mock = MockSlskd::start();
    mock.on(
        "DELETE",
        "/api/v0/transfers/downloads/all/completed",
        204,
        "",
    );
    let c = client(&mock);
    c.remove_completed_downloads().unwrap();
    let req = mock
        .requests()
        .into_iter()
        .find(|r| r.method == "DELETE")
        .unwrap();
    assert_eq!(req.path, "/api/v0/transfers/downloads/all/completed");
}

// --- error handling ---------------------------------------------------------

#[test]
fn unauthorized_maps_to_error() {
    let mock = MockSlskd::start();
    mock.require_key(KEY);
    mock.on(
        "GET",
        "/api/v0/application",
        200,
        r#"{"server":{"state":"Connected"}}"#,
    );
    // A client with the WRONG key must get Unauthorized.
    let bad = SlskdClient::new(mock.origin(), "wrong-key-value").unwrap();
    match bad.application() {
        Err(Error::Unauthorized) => {}
        other => panic!("expected Unauthorized, got {other:?}"),
    }
    // The right key works.
    let good = client(&mock);
    assert!(good.application().is_ok());
}

#[test]
fn search_conflict_429_surfaces_http_error() {
    let mock = MockSlskd::start();
    mock.on(
        "POST",
        "/api/v0/searches",
        429,
        "\"Only one concurrent operation is permitted\"",
    );
    let c = client(&mock);
    match c.create_search(&SearchRequest {
        search_text: "x".into(),
        ..Default::default()
    }) {
        Err(Error::Http { status: 429, .. }) => {}
        other => panic!("expected HTTP 429, got {other:?}"),
    }
}

#[test]
fn not_found_404_surfaces() {
    let mock = MockSlskd::start();
    let id = "99999999-9999-9999-9999-999999999999";
    mock.on(
        "GET",
        &format!("/api/v0/searches/{id}"),
        404,
        "\"not found\"",
    );
    let c = client(&mock);
    match c.get_search(id, false) {
        Err(Error::Http { status: 404, .. }) => {}
        other => panic!("expected HTTP 404, got {other:?}"),
    }
}

#[test]
fn application_state_parsed() {
    let mock = MockSlskd::start();
    mock.on(
        "GET",
        "/api/v0/application",
        200,
        r#"{"server":{"address":"vps.slsknet.org","state":"Connected, LoggedIn"},"version":"0.26.2"}"#,
    );
    let c = client(&mock);
    let v = c.application().unwrap();
    assert_eq!(v["server"]["state"], "Connected, LoggedIn");
    assert_eq!(v["version"], "0.26.2");
}

#[test]
fn session_enabled_is_anonymous() {
    let mock = MockSlskd::start();
    mock.require_key(KEY);
    mock.on("GET", "/api/v0/session/enabled", 200, "true");
    // Even a wrong key is allowed on the anonymous endpoint.
    let bad = SlskdClient::new(mock.origin(), "nope").unwrap();
    assert!(bad.session_enabled().unwrap());
}
