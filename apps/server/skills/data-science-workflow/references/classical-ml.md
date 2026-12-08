# Classical machine learning

1. Profile the data and keep a record of cleaning decisions. Check the schema, target validity, missingness, duplicates, class balance, and features that would be unavailable at prediction time. Resolve obvious data errors and document exclusions that affect evaluation.
2. Choose a split that matches deployment. Use grouping for repeated entities or related records, time order for forecasting or future predictions, and stratification when appropriate for classification. Fit imputation, encoding, scaling, resampling, and feature selection on training data inside the pipeline and inside each cross-validation fold.
3. Establish a simple baseline and choose candidate models for the metric, data size, and operating constraints. Tune on validation or cross-validation within the requested budget. Record the trials and evaluate the chosen configuration on held-out data where available.
4. Save the fitted preprocessing and model as a loadable pipeline. Include feature names and schema, label mapping for classifiers, split IDs or a split recipe, trial results, and the held-out metrics. Verify predictions from the saved bundle on a small batch.
