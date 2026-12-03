/start "Welcome to lazygram" HTML mute
text "You wrote: {text}"
callback_query "Received" alert
inline_query []

/photo "A caption" ./assets/photo.jpg
/document "Manual" ./assets/manual.pdf
/location 16.8409 96.1735
/poll "Tea?" [Yes, No]
/send "Choose" [Yes:yes, No:no] mute HTML
/edit "Updated" 12345 7
/album [photo:https://example.com/a.jpg, video:BAACAg]
/welcome "Welcome" | photo:https://example.com/a.jpg "A photo"
/reply "Reply to the incoming message"
/forward
/copy
/webhook https://example.com/hook
/off
/ban 67890
/count 12345
