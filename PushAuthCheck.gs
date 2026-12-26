function oneSignalAuthCheck() {
  var r = UrlFetchApp.fetch('https://api.onesignal.com/notifications?limit=1', { muteHttpExceptions: true });
  Logger.log('HTTP ' + r.getResponseCode());
}
