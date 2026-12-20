# Conversations keep a snapshot of their context items

When a context item (such as an article) is first sent in a conversation, its content (title, URL, body) is copied into the conversation. The link back to the original becomes empty when the original is deleted. Cleanup deletes old articles routinely, and without the copy, continuing an older conversation would silently lose the text it was about. We chose this over exempting referenced articles from cleanup, which would let conversations decide how long library data is kept.
